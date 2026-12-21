import chad from "./manifests/chad.json" with { type: "json" };
import elma from "./manifests/elma.json" with { type: "json" };
import kanna from "./manifests/kanna.json" with { type: "json" };
import lucoa from "./manifests/lucoa.json" with { type: "json" };
import tohru from "./manifests/tohru.json" with { type: "json" };

export type Op =
  | "issue-ensure"
  | "issue-link"
  | "issue-sync"
  | "issue-scrub"
  | "comment"
  | "issue-close"
  | "pr-open"
  | "review"
  | "check"
  | "evidence"
  | "merge"
  | "pr-close"
  | "push";

export interface Role {
  readonly name: string;
  readonly check?: string;
  readonly ops: readonly Op[];
  readonly manifest: { readonly name: string; readonly default_permissions: Readonly<Record<string, string>> };
}

export const ROLES: Readonly<Record<string, Role>> = {
  tohru: { name: "Tohru", ops: ["issue-ensure", "issue-link", "issue-sync", "issue-scrub", "comment", "issue-close", "pr-open", "merge", "pr-close", "push"], manifest: tohru },
  kanna: { name: "Kanna", check: "kanna/review", ops: ["comment", "review", "check"], manifest: kanna },
  chad: { name: "Chad", check: "chad/security", ops: ["issue-ensure", "comment", "review", "check"], manifest: chad },
  elma: { name: "Elma", check: "elma/test", ops: ["issue-ensure", "comment", "review", "check", "evidence"], manifest: elma },
  lucoa: { name: "Lucoa", check: "lucoa/design", ops: ["issue-ensure", "comment", "review", "check", "evidence"], manifest: lucoa },
};

export const MANIFESTS = { tohru, kanna, elma, lucoa, chad } as const;

export function role(bot: string): Role | undefined {
  return Object.hasOwn(ROLES, bot) ? ROLES[bot] : undefined;
}

export type Permissions = Record<string, "read" | "write">;

export function granted(bot: string, permission: string, level: "read" | "write"): boolean {
  const have = role(bot)?.manifest.default_permissions[permission];
  return have === "write" || (have === "read" && level === "read");
}

const READ_PERMISSIONS = ["contents", "issues", "pull_requests", "checks", "statuses", "actions"];

export function readPermissions(bot: string): Permissions {
  const permissions: Permissions = { metadata: "read" };
  for (const permission of READ_PERMISSIONS) {
    if (granted(bot, permission, "read")) permissions[permission] = "read";
  }
  return permissions;
}
