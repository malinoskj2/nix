import { backoffDelay, requestJson, sleep, type RetryOptions } from "./http.ts";
import type { Activity, FullReport, HacktivityItem, ReportJson } from "./types.ts";

export const BASE_URL = "https://hackerone.com";
const GRAPHQL_URL = `${BASE_URL}/graphql`;
const PAGE_SIZE = 100;
const SEARCH_WINDOW = 10_000;

interface GraphQLResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

const RATE_LIMIT_RE = /rate.?limit|too many requests|throttl/i;

export async function graphql<T>(
  query: string,
  variables: Record<string, unknown>,
  opts?: RetryOptions,
): Promise<T> {
  const attempts = opts?.attempts ?? 6;
  for (let attempt = 1; ; attempt++) {
    const res = await requestJson<GraphQLResponse<T>>(
      GRAPHQL_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      opts,
    );
    if (res.errors?.length) {
      const message = res.errors.map((e) => e.message).join("; ");
      if (RATE_LIMIT_RE.test(message) && attempt < attempts) {
        const delay = backoffDelay(attempt, opts);
        opts?.log?.(`GraphQL rate limited, retrying in ${Math.round(delay)}ms (attempt ${attempt}/${attempts}): ${message}`);
        await sleep(delay);
        continue;
      }
      throw new Error(`GraphQL error: ${message}`);
    }
    if (!res.data) throw new Error("GraphQL response had no data");
    return res.data;
  }
}

const HACKTIVITY_QUERY = `
query HacktivityByProgram($query: String!, $from: Int, $size: Int) {
  search(
    index: CompleteHacktivityReportIndex
    query_string: $query
    from: $from
    size: $size
    sort: { field: "disclosed_at", direction: DESC }
  ) {
    total_count
    nodes {
      __typename
      ... on HacktivityDocument {
        _id
        cwe
        severity_rating
        total_awarded_amount
        disclosed
        reporter { username }
        team { handle currency }
        report { _id title url disclosed_at }
      }
    }
  }
}`;

interface HacktivityNode {
  __typename: string;
  _id?: string;
  cwe?: string | null;
  severity_rating?: string | null;
  total_awarded_amount?: number | null;
  disclosed?: boolean | null;
  reporter?: { username?: string | null } | null;
  team?: { handle?: string | null; currency?: string | null } | null;
  report?: { _id: string; title?: string | null; url?: string | null; disclosed_at?: string | null } | null;
}

const HANDLE_RE = /^[A-Za-z0-9_.-]+$/;

export function hacktivityQueryString(handle: string): string {
  if (!HANDLE_RE.test(handle)) throw new Error(`invalid program handle: ${handle}`);
  return `team_handle:${handle} AND disclosed:true`;
}

export function toHacktivityItem(node: HacktivityNode): HacktivityItem | null {
  const id = node.report?._id ?? node._id;
  if (!id) return null;
  return {
    id: String(id),
    title: node.report?.title ?? "(title not disclosed)",
    url: node.report?.url ?? `${BASE_URL}/reports/${id}`,
    severity: node.severity_rating ?? null,
    bounty: node.total_awarded_amount ?? null,
    currency: node.team?.currency ?? null,
    disclosedAt: node.report?.disclosed_at ?? null,
    weakness: node.cwe ?? null,
    reporter: node.reporter?.username ?? null,
  };
}

export async function listDisclosed(handle: string, opts?: RetryOptions): Promise<HacktivityItem[]> {
  const query = hacktivityQueryString(handle);
  const byId = new Map<string, HacktivityItem>();
  let total = Infinity;
  for (let from = 0; from < Math.min(total, SEARCH_WINDOW); from += PAGE_SIZE) {
    const data = await graphql<{ search: { total_count: number; nodes: HacktivityNode[] } }>(
      HACKTIVITY_QUERY,
      { query, from, size: PAGE_SIZE },
      opts,
    );
    total = data.search.total_count;
    for (const node of data.search.nodes) {
      if (node.__typename !== "HacktivityDocument" || node.disclosed === false) continue;
      const item = toHacktivityItem(node);
      if (item && node.team?.handle?.toLowerCase() === handle.toLowerCase()) byId.set(item.id, item);
    }
    if (data.search.nodes.length === 0) break;
  }
  if (total > SEARCH_WINDOW) {
    opts?.log?.(`warning: ${total} results exceed the ${SEARCH_WINDOW}-result search window; only the newest are listed`);
  } else if (Number.isFinite(total) && byId.size < total) {
    opts?.log?.(`warning: search reported ${total} reports but ${byId.size} were listed`);
  }
  return [...byId.values()];
}

const ATTACHMENT_FIELDS = "attachments { _id file_name content_type expiring_url file_size }";
const ATTACHMENT_TYPES = [
  "Comment", "BugFiled", "BugNew", "BugTriaged", "BugResolved", "BugInformative", "BugNotApplicable",
  "BugDuplicate", "BugSpam", "BugNeedsMoreInfo", "BugReopened", "BountyAwarded", "SwagAwarded",
  "AgreedOnGoingPublic", "ReportBecamePublic", "ReportSeverityUpdated", "CancelledDisclosureRequest",
  "ManuallyDisclosed", "BountySuggested", "HackerRequestedMediation", "NotEligibleForBounty",
];

const ACTIVITIES_QUERY = `
query ReportActivities($id: Int!, $after: String) {
  report(id: $id) {
    _id
    activities(first: 100, after: $after) {
      total_count
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          __typename
          ... on ActivityInterface {
            _id
            message
            created_at
            internal
            actor {
              __typename
              ... on User { username name }
              ... on Team { handle name }
            }
          }
          ${ATTACHMENT_TYPES.map((t) => `... on Activities${t} { ${ATTACHMENT_FIELDS} }`).join("\n          ")}
          ... on ActivitiesBountyAwarded { bounty { amount bonus_amount awarded_amount awarded_bonus_amount awarded_currency } }
          ... on ActivitiesBountySuggested { bounty_amount bonus_amount }
          ... on ActivitiesReportSeverityUpdated { old_severity { rating score } new_severity { rating score } }
          ... on ActivitiesBugDuplicate { original_report_id }
          ... on ActivitiesReportTitleUpdated { old_title new_title }
          ... on ActivitiesCveIdAdded { cve_ids }
          ... on ActivitiesReferenceIdAdded { reference reference_url }
          ... on ActivitiesChangedScope { old_scope { asset_identifier } new_scope { asset_identifier } }
          ... on ActivitiesReportVulnerabilityTypesUpdated { old_weakness { name } new_weakness { name } }
          ... on ActivitiesUserAssignedToBug { assigned_user { username } }
          ... on ActivitiesGroupAssignedToBug { assigned_group { name } }
        }
      }
    }
  }
}`;

interface ActivitiesPage {
  report: {
    activities: {
      total_count: number;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: { node: Activity }[];
    };
  } | null;
}

export function parseReportId(input: string): number {
  const m = /^(?:https?:\/\/hackerone\.com\/reports\/)?(\d{1,10})(?:\.json)?\/?$/.exec(input.trim());
  if (!m) throw new Error(`invalid report id: ${input}`);
  return Number(m[1]);
}

export async function fetchReportJson(id: number, opts?: RetryOptions): Promise<ReportJson> {
  return requestJson<ReportJson>(`${BASE_URL}/reports/${id}.json`, {}, opts);
}

export async function fetchActivities(id: number, opts?: RetryOptions): Promise<{ activities: Activity[]; total: number }> {
  const activities: Activity[] = [];
  let after: string | null = null;
  let total = 0;
  for (let page = 0; page < 100; page++) {
    const data: ActivitiesPage = await graphql<ActivitiesPage>(ACTIVITIES_QUERY, { id, after }, opts);
    const conn = data.report?.activities;
    if (!conn) break;
    total = conn.total_count;
    activities.push(...conn.edges.map((e) => e.node));
    if (!conn.pageInfo.hasNextPage || !conn.pageInfo.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  activities.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
  return { activities, total };
}

export async function fetchFullReport(id: number, opts?: RetryOptions): Promise<FullReport> {
  const report = await fetchReportJson(id, opts);
  const { activities, total } = await fetchActivities(id, opts);
  return { report, activities, activitiesTotal: total, fetchedAt: new Date().toISOString() };
}
