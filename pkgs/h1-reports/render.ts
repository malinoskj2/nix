import type { Activity, Actor, FullReport, HacktivityItem, ReportAttachment, ReportJson } from "./types.ts";

const BASE_URL = "https://hackerone.com";

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").replace(/:\d\d\.\d+Z$/, " UTC");
}

export function escapeInline(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\`*_{}\[\]()<>#+!|~])/g, "\\$1")
    .trim();
}

export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url, BASE_URL);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.href.replace(/[()<> |]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
  } catch {
    return null;
  }
}

function link(text: string, url: string | null | undefined): string {
  const u = safeUrl(url);
  return u ? `[${escapeInline(text)}](<${u}>)` : escapeInline(text);
}

const FENCE_RE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;

function fenceTracker(): { step(line: string): boolean; readonly open: string | null } {
  let open: string | null = null;
  return {
    step(line: string): boolean {
      const m = FENCE_RE.exec(line);
      if (m) {
        const fence = m[1]!;
        if (open === null) open = fence;
        else if (fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
        return true;
      }
      return open !== null;
    },
    get open() {
      return open;
    },
  };
}

export function balanceFences(text: string): string {
  const { open } = scanLines(text, (line) => line);
  if (!open) return text;
  return `${text.replace(/\n*$/, "")}\n${" ".repeat(open.base)}${open.marker}`;
}

export function body(text: string | null | undefined, attachments?: Map<string, ReportAttachment>, headingShift = 2): string {
  let src = (text ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (headingShift) src = setextToAtx(src);
  const out = mapProseLines(src, (line) => {
    const shifted = headingShift ? line.replace(/^ {0,3}(#{1,6})(?=\s|$)/, (_, h: string) => "#".repeat(Math.min(6, h.length + headingShift))) : line;
    return mapOutsideCodeSpans(shifted, (part) => {
      const escaped = escapeProseHtml(part);
      return attachments?.size ? linkAttachmentRefs(escaped, attachments) : escaped;
    });
  });
  return balanceFences(out);
}

export function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function escapeHtml(text: string): string {
  return text.replace(/&(?=#\d+;|#[xX][0-9a-fA-F]+;|[A-Za-z][A-Za-z0-9]*;)/g, "&amp;").replace(/</g, "&lt;");
}

const PRESERVED_RE = new RegExp(
  [
    String.raw`(?<=(?:^|[^\\])(?:\\\\)*)(?<text>!?\[(?:[^\[\]\\]|\\.)*\])(?<dest>\(<(?:[^<>\\]|\\.)*>(?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?[ \t]*\))`,
    String.raw`<[A-Za-z][A-Za-z0-9+.\-]{1,31}:[^<>\x00-\x20]*>`,
    String.raw`<[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~\-]+@[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)*>`,
  ].join("|"),
  "g",
);

function escapeProseHtml(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(PRESERVED_RE)) {
    out += escapeHtml(text.slice(last, m.index));
    const dest = m.groups?.["dest"];
    out += dest ? escapeHtml(m.groups?.["text"] ?? "") + dest : m[0];
    last = m.index + m[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

function mapOutsideCodeSpans(line: string, fn: (part: string) => string): string {
  return line
    .split(/(`+[^`]*`+)/)
    .map((part, i) => (i % 2 ? part : fn(part)))
    .join("");
}

const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const NOT_PARAGRAPH_RE = /^ {0,3}([-*+>#|]|\d+[.)]\s|`{3}|~{3})|^\s*$|^( {4}|\t)/;

function setextToAtx(text: string): string {
  const lines = text.split("\n");
  const fences = fenceTracker();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fences.step(line) || i === 0) continue;
    const u = SETEXT_RE.exec(line);
    const prev = lines[i - 1]!;
    const prevPrev = i >= 2 ? lines[i - 2]! : "";
    if (u && !NOT_PARAGRAPH_RE.test(prev) && /^\s*$/.test(prevPrev) && !FENCE_RE.test(prev)) {
      lines[i - 1] = `${u[1]![0] === "=" ? "#" : "##"} ${prev.trim()}`;
      lines.splice(i, 1);
      i--;
    }
  }
  return lines.join("\n");
}

function columns(s: string, start = 0): number {
  let col = start;
  for (const c of s) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return col;
}

const LIST_MARKER_RE = /^(?:[-*+]|(\d{1,9})[.)])(?=[ \t]|$)/;
const THEMATIC_RE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ATX_RE = /^#{1,6}(?:[ \t]|$)/;
const FENCE_OPEN_RE = /^(`{3,}(?=[^`]*$)|~{3,})/;

function closesFence(rest: string, open: string): boolean {
  const m = /^(`{3,}|~{3,})[ \t]*$/.exec(rest);
  return !!m && m[1]![0] === open[0] && m[1]!.length >= open.length;
}

function interruptsParagraph(rest: string): boolean {
  if (FENCE_OPEN_RE.test(rest) || ATX_RE.test(rest) || THEMATIC_RE.test(rest) || rest[0] === ">") return true;
  const m = LIST_MARKER_RE.exec(rest);
  return !!m && /\S/.test(rest.slice(m[0].length)) && (m[1] === undefined || Number(m[1]) === 1);
}

function mapProseLines(text: string, fn: (line: string) => string): string {
  return scanLines(text, fn).out;
}

function scanLines(text: string, fn: (line: string) => string): { out: string; open: { marker: string; base: number } | null } {
  const lists: number[] = [];
  let fence: { marker: string; base: number } | null = null;
  let paragraph = false;
  let blank = true;
  const out = text
    .split("\n")
    .map((line) => {
      const lead = /^[ \t]*/.exec(line)![0];
      const rest = line.slice(lead.length);
      if (!rest) {
        blank = true;
        return line;
      }
      const indent = columns(lead);
      const afterBlank = blank;
      blank = false;
      if (fence) {
        if (indent >= fence.base) {
          if (indent < fence.base + 4 && closesFence(rest, fence.marker)) fence = null;
          return line;
        }
        fence = null;
        paragraph = false;
      }
      const lazy = paragraph && !afterBlank;
      if (lazy && (indent - (lists.at(-1) ?? 0) >= 4 || !interruptsParagraph(rest))) return fn(line);
      while (lists.length && indent < lists.at(-1)!) lists.pop();
      const base = lists.at(-1) ?? 0;
      if (indent - base >= 4) {
        paragraph = false;
        return line;
      }
      const open = FENCE_OPEN_RE.exec(rest);
      if (open) {
        fence = { marker: open[1]!, base };
        paragraph = false;
        return line;
      }
      const marker = THEMATIC_RE.test(rest) ? null : LIST_MARKER_RE.exec(rest);
      if (marker) {
        const markerEnd = columns(marker[0], indent);
        const after = rest.slice(marker[0].length);
        const gap = /^[ \t]*/.exec(after)![0];
        const content = after.slice(gap.length);
        const width = columns(gap, markerEnd) - markerEnd;
        const contentIndent = !content || width > 4 ? markerEnd + 1 : markerEnd + width;
        lists.push(contentIndent);
        const inner = FENCE_OPEN_RE.exec(content);
        if (inner && width <= 4) {
          fence = { marker: inner[1]!, base: contentIndent };
          paragraph = false;
          return fn(line.slice(0, line.length - content.length)) + content;
        }
        paragraph = !!content;
        return fn(line);
      }
      paragraph = !ATX_RE.test(rest) && !THEMATIC_RE.test(rest);
      return fn(line);
    })
    .join("\n");
  return { out, open: fence };
}

function linkAttachmentRefs(text: string, attachments: Map<string, ReportAttachment>): string {
  return text
    .split(/(!?\[[^\]]*\]\((?:<[^<>]*>)?[^)]*\)|<[^<>]*>)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(/\{F(\d+)\}|\bF(\d+)\b/g, (whole, a: string | undefined, b: string | undefined) => {
            const att = attachments.get(a ?? b ?? "");
            if (!att) return whole;
            return link(att.file_name ? `F${att.id}: ${att.file_name}` : `F${att.id}`, att.expiring_url);
          }),
    )
    .join("");
}

export function actorName(actor: Actor | null | undefined): string {
  if (!actor) return "unknown";
  return actor.username ?? actor.handle ?? actor.name ?? "unknown";
}

function actorLink(actor: Actor | null | undefined): string {
  const name = actorName(actor);
  if (name === "unknown") return name;
  const label = actor?.__typename === "Team" ? `${name} (program)` : `@${name}`;
  return link(label, `${BASE_URL}/${encodeURIComponent(name)}`);
}

const ACTIVITY_NAMES: Record<string, string> = {
  BugFiled: "Report submitted",
  BugNew: "Changed state to New",
  BugTriaged: "Changed state to Triaged",
  BugResolved: "Changed state to Resolved",
  BugInformative: "Closed as Informative",
  BugNotApplicable: "Closed as Not Applicable",
  BugDuplicate: "Closed as Duplicate",
  BugSpam: "Closed as Spam",
  BugNeedsMoreInfo: "Changed state to Needs More Info",
  BugReopened: "Reopened",
  BugRetesting: "Retest requested",
  BountyAwarded: "Bounty awarded",
  BountySuggested: "Bounty suggested",
  SwagAwarded: "Swag awarded",
  AgreedOnGoingPublic: "Requested / agreed to disclosure",
  ReportBecamePublic: "Report disclosed",
  ManuallyDisclosed: "Manually disclosed",
  CancelledDisclosureRequest: "Cancelled disclosure request",
  ReportSeverityUpdated: "Severity updated",
  ReportTitleUpdated: "Title updated",
  ReportVulnerabilityTypesUpdated: "Weakness updated",
  ChangedScope: "Scope changed",
  CveIdAdded: "CVE ID added",
  ReferenceIdAdded: "Reference added",
  UserAssignedToBug: "Assigned to user",
  GroupAssignedToBug: "Assigned to group",
  NobodyAssignedToBug: "Unassigned",
  Comment: "Comment",
  ExternalUserJoined: "External user joined",
  HackerRequestedMediation: "Mediation requested",
  NotEligibleForBounty: "Marked not eligible for bounty",
  CommentsClosed: "Comments closed",
  BugCloned: "Report cloned",
};

export function activityLabel(typename: string): string {
  const key = typename.replace(/^Activities/, "");
  return ACTIVITY_NAMES[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function money(amount: string | number | null | undefined, currency?: string | null): string | null {
  if (amount === null || amount === undefined || amount === "") return null;
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount);
  const cur = (currency ?? "USD").toUpperCase();
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur, maximumFractionDigits: 2, minimumFractionDigits: n % 1 ? 2 : 0 }).format(n);
  } catch {
    return `${n} ${cur}`;
  }
}

function severityText(s: { rating?: string | null; score?: number | null } | null | undefined): string {
  if (!s?.rating && s?.score == null) return "none";
  const rating = s?.rating ? s.rating[0]!.toUpperCase() + s.rating.slice(1) : "Unrated";
  return s?.score != null ? `${rating} (${s.score})` : rating;
}

const CVSS_KEYS: [string, string, Record<string, string>][] = [
  ["attack_vector", "AV", { network: "N", adjacent: "A", adjacent_network: "A", local: "L", physical: "P" }],
  ["attack_complexity", "AC", { low: "L", high: "H" }],
  ["privileges_required", "PR", { none: "N", low: "L", high: "H" }],
  ["user_interaction", "UI", { none: "N", required: "R" }],
  ["scope", "S", { unchanged: "U", changed: "C" }],
  ["confidentiality", "C", { none: "N", low: "L", high: "H" }],
  ["integrity", "I", { none: "N", low: "L", high: "H" }],
  ["availability", "A", { none: "N", low: "L", high: "H" }],
];

export function cvssVector(metrics: Record<string, string> | null | undefined): string | null {
  if (!metrics) return null;
  const parts: string[] = [];
  for (const [key, abbr, values] of CVSS_KEYS) {
    const v = metrics[key];
    if (!v) return null;
    const code = values[v.toLowerCase()];
    if (!code) return null;
    parts.push(`${abbr}:${code}`);
  }
  return parts.join("/");
}

export function isLimitedDisclosure(report: ReportJson): boolean {
  return report.visibility !== "full";
}

function collectAttachments(data: FullReport): Map<string, ReportAttachment> {
  const map = new Map<string, ReportAttachment>();
  for (const a of data.report.attachments ?? []) map.set(String(a.id), a);
  for (const s of data.report.summaries ?? []) for (const a of s.attachments ?? []) map.set(String(a.id), a);
  for (const act of data.activities) {
    for (const a of act.attachments ?? []) {
      map.set(String(a._id), { id: a._id, file_name: a.file_name, expiring_url: a.expiring_url, file_size: a.file_size, type: a.content_type });
    }
  }
  return map;
}

export function participants(data: FullReport): Actor[] {
  const seen = new Map<string, Actor>();
  const reporter = data.report.reporter;
  if (reporter?.username) seen.set(reporter.username, { __typename: "User", username: reporter.username });
  for (const act of data.activities) {
    const name = actorName(act.actor);
    if (name !== "unknown" && !seen.has(name)) seen.set(name, act.actor!);
  }
  return [...seen.values()];
}

function attachmentLine(a: ReportAttachment): string {
  const size = a.file_size ? ` (${a.file_size} bytes)` : "";
  return `- ${link(`F${a.id}: ${a.file_name ?? "attachment"}`, a.expiring_url)}${size}`;
}

function activityDetails(act: Activity): string[] {
  const lines: string[] = [];
  const type = act.__typename.replace(/^Activities/, "");
  if (act.bounty) {
    const cur = act.bounty.awarded_currency;
    const amount = money(act.bounty.awarded_amount ?? act.bounty.amount, cur);
    const bonus = money(act.bounty.awarded_bonus_amount ?? act.bounty.bonus_amount, cur);
    if (amount) lines.push(`Bounty: **${amount}**`);
    if (bonus && Number(act.bounty.awarded_bonus_amount ?? act.bounty.bonus_amount) > 0) lines.push(`Bonus: **${bonus}**`);
  }
  if (type === "BountySuggested") {
    const amount = money(act.bounty_amount);
    if (amount) lines.push(`Suggested bounty: ${amount}`);
    const bonus = money(act.bonus_amount);
    if (bonus && Number(act.bonus_amount) > 0) lines.push(`Suggested bonus: ${bonus}`);
  }
  if (act.old_severity || act.new_severity) {
    lines.push(`Severity: ${severityText(act.old_severity)} → ${severityText(act.new_severity)}`);
  }
  if (act.original_report_id) {
    lines.push(`Duplicate of: ${link(`#${act.original_report_id}`, `${BASE_URL}/reports/${act.original_report_id}`)}`);
  }
  if (act.old_title || act.new_title) {
    lines.push(`Title: "${escapeInline(act.old_title)}" → "${escapeInline(act.new_title)}"`);
  }
  if (act.cve_ids?.length) lines.push(`CVE IDs: ${act.cve_ids.map(escapeInline).join(", ")}`);
  if (act.reference) lines.push(`Reference: ${link(act.reference, act.reference_url)}`);
  if (act.old_scope || act.new_scope) {
    lines.push(`Scope: ${escapeInline(act.old_scope?.asset_identifier) || "none"} → ${escapeInline(act.new_scope?.asset_identifier) || "none"}`);
  }
  if (act.old_weakness || act.new_weakness) {
    lines.push(`Weakness: ${escapeInline(act.old_weakness?.name) || "none"} → ${escapeInline(act.new_weakness?.name) || "none"}`);
  }
  if (act.assigned_user?.username) lines.push(`Assignee: @${escapeInline(act.assigned_user.username)}`);
  if (act.assigned_group?.name) lines.push(`Assignee group: ${escapeInline(act.assigned_group.name)}`);
  return lines;
}

function yamlString(s: string | null | undefined): string {
  return JSON.stringify(s ?? "");
}

export function renderReport(data: FullReport): string {
  const r = data.report;
  const attachments = collectAttachments(data);
  const reportUrl = r.url ?? `${BASE_URL}/reports/${r.id}`;
  const programHandle = r.team?.handle ?? "unknown";
  const programName = r.team?.profile?.name ?? programHandle;
  const limited = isLimitedDisclosure(r);
  const out: string[] = [];

  out.push("---");
  out.push(`id: ${r.id}`);
  out.push(`title: ${yamlString(r.title)}`);
  out.push(`url: ${yamlString(reportUrl)}`);
  out.push(`program: ${yamlString(programHandle)}`);
  out.push(`reporter: ${yamlString(r.reporter?.username)}`);
  out.push(`severity: ${yamlString(r.severity?.rating ?? r.severity_rating)}`);
  if (r.severity?.score != null) out.push(`cvss_score: ${r.severity.score}`);
  if (r.formatted_bounty) out.push(`bounty: ${yamlString(r.formatted_bounty)}`);
  out.push(`disclosure: ${limited ? "limited" : "full"}`);
  out.push(`reported_at: ${yamlString(r.submitted_at ?? r.created_at)}`);
  out.push(`disclosed_at: ${yamlString(r.disclosed_at)}`);
  if (data.fetchedAt) out.push(`fetched_at: ${yamlString(data.fetchedAt)}`);
  out.push("---", "");

  out.push(`# ${escapeInline(r.title) || `Report ${r.id}`}`, "");

  if (limited) {
    out.push(
      "> [!NOTE]",
      "> **Limited disclosure.** The program disclosed only part of this report (HackerOne visibility: " +
        `\`${escapeInline(r.visibility ?? "unknown")}\`). The original report body and comment text are not public; ` +
        "what is shown is the program's and/or researcher's summary plus the public timeline.",
      "",
    );
  }

  const meta: [string, string][] = [
    ["Report", link(`#${r.id}`, reportUrl)],
    ["Program", link(`${programName} (${programHandle})`, r.team?.url ?? `${BASE_URL}/${programHandle}`)],
    ["Reporter", r.reporter?.username ? link(`@${r.reporter.username}`, `${BASE_URL}/${encodeURIComponent(r.reporter.username)}`) : "—"],
    ["State", escapeInline([r.state, r.readable_substate ?? r.substate].filter(Boolean).join(" — ")) || "—"],
    ["Severity", severityText(r.severity ?? { rating: r.severity_rating })],
  ];
  const vector = cvssVector(r.severity?.metrics);
  if (vector) meta.push(["CVSS vector", `\`${vector}\``]);
  if (r.severity?.author_type) meta.push(["Severity set by", escapeInline(r.severity.author_type)]);
  meta.push(["Weakness", escapeInline(r.weakness?.name) || "—"]);
  meta.push(["CVE IDs", r.cve_ids?.length ? r.cve_ids.map(escapeInline).join(", ") : "—"]);
  if (r.structured_scope?.asset_identifier) {
    meta.push(["Asset", `${escapeInline(r.structured_scope.asset_identifier)} (${escapeInline(r.structured_scope.asset_type)})`]);
  }
  const bounties = data.activities.filter((a) => a.bounty);
  const bountyParts = bounties
    .map((a) => {
      const cur = a.bounty!.awarded_currency;
      const amt = money(a.bounty!.awarded_amount ?? a.bounty!.amount, cur);
      const bonusRaw = a.bounty!.awarded_bonus_amount ?? a.bounty!.bonus_amount;
      const bonus = Number(bonusRaw) > 0 ? ` + ${money(bonusRaw, cur)} bonus` : "";
      return amt ? `${amt}${bonus} (${formatDate(a.created_at)})` : null;
    })
    .filter(Boolean);
  meta.push(["Bounty", escapeInline(r.formatted_bounty) || (r.bounty_amount ? money(r.bounty_amount)! : "—")]);
  if (bountyParts.length) meta.push(["Bounty awards", bountyParts.join("; ")]);
  meta.push(["Reported", formatDate(r.submitted_at ?? r.created_at)]);
  meta.push(["Disclosed", formatDate(r.disclosed_at)]);
  meta.push(["Disclosure", limited ? "Limited (summary only)" : "Full"]);
  if (r.original_report_id) meta.push(["Duplicate of", link(`#${r.original_report_id}`, r.original_report_url ?? `${BASE_URL}/reports/${r.original_report_id}`)]);
  if (r.vote_count != null) meta.push(["Upvotes", String(r.vote_count)]);
  const people = participants(data);
  meta.push(["Participants", people.length ? people.map(actorLink).join(", ") : "—"]);

  out.push("| Field | Value |", "| --- | --- |");
  for (const [k, v] of meta) out.push(`| ${k} | ${v.replace(/(?<!\\)\|/g, "\\|")} |`);
  out.push("");

  if (r.severity?.metrics && Object.keys(r.severity.metrics).length) {
    out.push("<details><summary>CVSS metrics</summary>", "");
    for (const [k, v] of Object.entries(r.severity.metrics)) out.push(`- ${escapeInline(k.replace(/_/g, " "))}: ${escapeInline(String(v))}`);
    out.push("", "</details>", "");
  }

  for (const [category, heading] of [["team", `Summary by ${escapeInline(programName)}`], ["researcher", "Researcher summary"]] as const) {
    const s = r.summaries?.find((x) => x.category === category);
    if (!s?.content?.trim()) continue;
    out.push(`## ${heading}`, "");
    const by = s.user?.username ? `by @${escapeInline(s.user.username)}` : "";
    const when = s.updated_at ? `Updated ${formatDate(s.updated_at)}` : "";
    if (when || by) out.push(`_${[when, by].filter(Boolean).join(" ")}_`, "");
    out.push(body(s.content, attachments), "");
    if (s.attachments?.length) {
      out.push("**Attachments:**", "", ...s.attachments.map(attachmentLine), "");
    }
  }

  out.push("## Vulnerability details", "");
  if (r.vulnerability_information?.trim()) {
    out.push(body(r.vulnerability_information, attachments), "");
  } else {
    out.push(limited ? "_The original report body was not disclosed._" : "_No report body was returned._", "");
  }

  if (r.attachments?.length) {
    out.push("## Attachments", "", ...r.attachments.map(attachmentLine), "");
    out.push("_Attachment links are signed URLs that expire shortly after export._", "");
  }

  out.push("## Timeline", "");
  if (data.activitiesTotal != null && data.activitiesTotal > data.activities.length) {
    out.push(`_${data.activitiesTotal - data.activities.length} of ${data.activitiesTotal} activities were not returned._`, "");
  }
  if (!data.activities.length) out.push("_No public activity._", "");
  for (const act of data.activities) {
    const label = activityLabel(act.__typename);
    out.push(`### ${formatDate(act.created_at)} — ${label} — ${actorLink(act.actor)}`, "");
    if (act.internal) out.push("_Internal activity._", "");
    const details = activityDetails(act);
    if (details.length) out.push(...details.map((d) => `- ${d}`), "");
    if (act.message?.trim()) {
      out.push(quote(body(act.message, attachments, 3)), "");
    } else if (act.message === null && act.__typename === "ActivitiesComment") {
      out.push("_Comment text not disclosed._", "");
    }
    if (act.attachments?.length) {
      out.push("**Attachments:**", "");
      for (const a of act.attachments) {
        out.push(attachmentLine({ id: a._id, file_name: a.file_name, expiring_url: a.expiring_url, file_size: a.file_size }));
      }
      out.push("");
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
}

export function slugify(title: string | null | undefined, max = 60): string {
  const slug = (title ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return slug || "report";
}

export function reportFileName(id: string | number, title: string | null | undefined): string {
  return `${id}-${slugify(title)}.md`;
}

export function formatBounty(item: Pick<HacktivityItem, "bounty" | "currency">): string {
  return item.bounty != null ? money(item.bounty, item.currency) ?? "—" : "—";
}

export function renderIndex(handle: string, items: HacktivityItem[], files: Map<string, string>, generatedAt = new Date().toISOString()): string {
  const out: string[] = [
    `# ${escapeInline(handle)} — disclosed HackerOne reports`,
    "",
    `${items.length} disclosed reports. Generated ${formatDate(generatedAt)} from ${link(`hackerone.com/${handle}/hacktivity`, `${BASE_URL}/${handle}/hacktivity`)}.`,
    "",
    "| ID | Title | Severity | Bounty | Disclosed | Weakness |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const it of items) {
    const file = files.get(it.id);
    const title = file ? `[${escapeInline(it.title)}](<${encodeURI(file)}>)` : escapeInline(it.title);
    out.push(
      `| ${link(String(it.id), it.url)} | ${title} | ${escapeInline(it.severity) || "—"} | ${formatBounty(it)} | ${formatDate(it.disclosedAt).slice(0, 10)} | ${escapeInline(it.weakness) || "—"} |`,
    );
  }
  return out.join("\n") + "\n";
}
