import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hacktivityQueryString, parseReportId, toHacktivityItem } from "./hackerone.ts";
import {
  activityLabel,
  balanceFences,
  body,
  cvssVector,
  escapeInline,
  renderIndex,
  renderReport,
  reportFileName,
  safeUrl,
} from "./render.ts";
import type { FullReport } from "./types.ts";

const fixture = (name: string): FullReport =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as FullReport;

const sortedActivities = (data: FullReport): FullReport => ({
  ...data,
  activities: [...data.activities].sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "")),
});

test("584603: limited disclosure with Valve summary, severity, bounty and timeline", () => {
  const md = renderReport(fixture("584603.json"));
  assert.match(md, /^---\nid: 584603\n/);
  assert.match(md, /^# RCE on CS:GO client using unsanitized entity ID in EntityMsg message$/m);
  assert.match(md, /\*\*Limited disclosure\.\*\*/);
  assert.match(md, /\| Severity \| Critical \(9\.6\) \|/);
  assert.match(md, /\| CVSS vector \| `AV:N\/AC:L\/PR:N\/UI:R\/S:C\/C:H\/I:H\/A:H` \|/);
  assert.match(md, /\| Bounty \| \$9,000 \|/);
  assert.match(md, /\| Weakness \| Out-of-bounds Read \|/);
  assert.match(md, /\| Reporter \| \[@teapotd\]/);
  assert.match(md, /^## Summary by Valve$/m);
  assert.ok(md.includes("```cpp\nvoid ProcessEntityMessage(CSVCMsg_EntityMsg *msg) {\n"), "cpp code block intact");
  assert.ok(md.includes("```\nmessage CSVCMsg_EntityMsg {\n    optional int32 ent_index = 1;"), "protobuf block intact");
  assert.match(md, /^#### Impact$/m);
  assert.match(md, /^#### Exploitation$/m);
  assert.match(md, /_The original report body was not disclosed\._/);
  assert.match(md, /— Bounty awarded — \[@percybysshe\]/);
  assert.match(md, /- Bounty: \*\*\$9,000\*\*/);
  assert.match(md, /- Severity: Critical → Critical \(9\.6\)/);
  assert.match(md, /_Comment text not disclosed\._/);
  assert.equal((md.match(/^### \d{4}-/gm) ?? []).length, 29);
  assert.equal((md.match(/^```/gm) ?? []).length % 2, 0);
});

test("full disclosure: body, comments, attachments, bounty awards and change details", () => {
  const md = renderReport(sortedActivities(fixture("full-disclosure.json")));
  assert.doesNotMatch(md, /Limited disclosure/);
  assert.match(md, /^disclosure: full$/m);
  assert.match(md, /^title: "Stored XSS \| in <profile> name"$/m);
  assert.match(md, /^# Stored XSS \\\| in \\<profile\\> name$/m);
  assert.match(md, /\| CVE IDs \| CVE-2023-0001 \|/);
  assert.match(md, /\| Program \| \[Example Corp \\\(example\\\)\]\(<https:\/\/hackerone\.com\/example>\) \|/);
  assert.match(md, /^## Summary by Example Corp\n\n_Updated 2023-03-04 05:00 UTC by @bob_\n\nFixed by encoding output\.$/m);
  assert.match(md, /^## Researcher summary\n\n_by @alice_\n\nThanks for the quick fix!$/m);
  assert.match(md, /^#### Summary$/m);
  assert.match(md, /^#### Steps$/m);
  assert.ok(md.includes("```html\n<script>alert(1)</script>\n## not a heading\nF77\n```"), "code block content untouched");
  assert.match(md, /See \[F77: poc\.png\]\(<https:\/\/example\.invalid\/poc\.png>\) and \[F78: video\.mp4\]/);
  assert.ok(md.includes("unterminated();\n```\n"), "unterminated fence closed");
  assert.ok(md.includes("> Can you share a video?\n> ```\n> open fence\n> ```\n"), "comment quoted and fence closed");
  assert.match(md, /- \[F77: poc\.png\]\(<https:\/\/example\.invalid\/poc\.png>\) \(1234 bytes\)/);
  assert.match(md, /- \[F78: video\.mp4\]\(<https:\/\/example\.invalid\/video\.mp4>\) \(999 bytes\)/);
  assert.match(md, /- Bounty: \*\*\$1,000\*\*\n- Bonus: \*\*\$500\*\*/);
  assert.match(md, /\| Bounty awards \| \$1,000 \+ \$500 bonus/);
  assert.match(md, /- Severity: Medium \(5\) → High \(7\.1\)/);
  assert.match(md, /- Duplicate of: \[\\#42\]\(<https:\/\/hackerone\.com\/reports\/42>\)/);
  assert.match(md, /— Something New — unknown/);
  assert.match(md, /_1 of 8 activities were not returned\._/);
  assert.match(md, /\| Participants \| \[@alice\].*\[@triager\\_tom\].*\[example \\\(program\\\)\]/);
  const order = ["Report submitted", "Comment — [@triager", "Comment — [@alice", "Severity updated", "Bounty awarded", "Closed as Duplicate", "Something New"];
  const positions = order.map((s) => md.indexOf(s));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.ok(positions.every((p) => p > 0));
});

test("balanceFences closes only unbalanced fences", () => {
  assert.equal(balanceFences("a\n```\nb\n```"), "a\n```\nb\n```");
  assert.equal(balanceFences("a\n````py\nb\n```\n"), "a\n````py\nb\n```\n````");
  assert.equal(balanceFences("~~~\nx"), "~~~\nx\n~~~");
});

test("body leaves code untouched and demotes prose headings", () => {
  const atts = new Map([["5", { id: 5, file_name: "a.txt", expiring_url: "https://x.invalid/a" }]]);
  assert.equal(body("# H\n`{F5}` {F5}\n\n    {F5}", atts), "### H\n`{F5}` [F5: a.txt](<https://x.invalid/a>)\n\n    {F5}");
  assert.equal(body("- item\n---\n\npara\n===", undefined), "- item\n---\n\n### para");
});

test("escapeInline and safeUrl neutralise markup and unsafe schemes", () => {
  assert.equal(escapeInline("a|b\n[c](d)"), "a\\|b \\[c\\]\\(d\\)");
  assert.equal(safeUrl("javascript:alert(1)"), null);
  assert.equal(safeUrl("/teapotd"), "https://hackerone.com/teapotd");
  assert.equal(safeUrl("https://x.invalid/a b(c)"), "https://x.invalid/a%20b%28c%29");
});

test("cvssVector needs all metrics", () => {
  assert.equal(cvssVector({ attack_vector: "network" }), null);
  assert.equal(cvssVector(null), null);
});

test("activityLabel maps known and unknown types", () => {
  assert.equal(activityLabel("ActivitiesBugTriaged"), "Changed state to Triaged");
  assert.equal(activityLabel("ActivitiesFooBarBaz"), "Foo Bar Baz");
});

test("index renders a row per report with links to files", () => {
  const items = [
    toHacktivityItem({ __typename: "HacktivityDocument", _id: "584603", severity_rating: "Critical", total_awarded_amount: 9000, cwe: "Out-of-bounds Read", team: { handle: "valve", currency: "usd" }, report: { _id: "584603", title: "RCE | CS:GO", url: "https://hackerone.com/reports/584603", disclosed_at: "2021-05-27T16:54:18.221Z" } })!,
    toHacktivityItem({ __typename: "HacktivityDocument", _id: "1", severity_rating: null, total_awarded_amount: null, report: null })!,
  ];
  const files = new Map([["584603", reportFileName("584603", "RCE | CS:GO")]]);
  const md = renderIndex("valve", items, files, "2026-01-01T00:00:00.000Z");
  assert.match(md, /^# valve — disclosed HackerOne reports$/m);
  assert.match(md, /^2 disclosed reports\./m);
  assert.match(md, /\| \[584603\]\(<https:\/\/hackerone\.com\/reports\/584603>\) \| \[RCE \\\| CS:GO\]\(<584603-rce-cs-go\.md>\) \| Critical \| \$9,000 \| 2021-05-27 \| Out-of-bounds Read \|/);
  assert.match(md, /\| \[1\]\(<https:\/\/hackerone\.com\/reports\/1>\) \| \\\(title not disclosed\\\) \| — \| — \| — \| — \|/);
});

test("input validation", () => {
  assert.equal(parseReportId("584603"), 584603);
  assert.equal(parseReportId("https://hackerone.com/reports/584603"), 584603);
  assert.throws(() => parseReportId("../etc"));
  assert.equal(hacktivityQueryString("valve"), "team_handle:valve AND disclosed:true");
  assert.throws(() => hacktivityQueryString("valve OR x:y"));
  assert.equal(reportFileName(5, "../../etc/passwd"), "5-etc-passwd.md");
});

const comment = (id: string, message: string, at: string) => ({
  __typename: "ActivitiesComment",
  _id: id,
  message,
  created_at: at,
  actor: { __typename: "User", username: `user${id}` },
});

const withActivities = (...activities: ReturnType<typeof comment>[]): FullReport => {
  const base = fixture("full-disclosure.json");
  return { report: base.report, activities };
};

const timelineHeadings = (md: string) => (md.match(/^### \d{4}-.*$/gm) ?? []).length;

test("raw HTML in messages is escaped so later content survives", () => {
  const md = renderReport(
    withActivities(
      comment("1", "Start <!-- never closed", "2024-01-01T00:00:00Z"),
      comment("2", "<script>\nalert(document.cookie)", "2024-01-02T00:00:00Z"),
      comment("3", "Run `cp <from> <to>` then cp <from> <argument> in <steamapps> &amp; done & ok", "2024-01-03T00:00:00Z"),
      comment("4", "after", "2024-01-04T00:00:00Z"),
    ),
  );
  assert.ok(md.includes("> Start &lt;!-- never closed"));
  assert.ok(md.includes("> &lt;script>\n> alert(document.cookie)"));
  assert.ok(md.includes("> Run `cp <from> <to>` then cp &lt;from> &lt;argument> in &lt;steamapps> &amp;amp; done & ok"));
  assert.equal(timelineHeadings(md), 4);
  assert.match(md, /^### 2024-01-04 00:00 UTC — Comment — \[@user4\]/m);
  assert.doesNotMatch(md.slice(md.indexOf("## Timeline")), /<(?:!--|script)/);
});

test("HTML inside fenced and indented code is left alone", () => {
  assert.equal(body("```\n<b>&amp;</b>\n```\n    <i>\n<u>"), "```\n<b>&amp;</b>\n```\n    <i>\n&lt;u>");
});

test("comment headings cannot pass for timeline entries", () => {
  const md = renderReport(
    withActivities(
      comment("1", "# 2024-01-09 00:00 UTC — Bounty awarded — @evil\n### Fake entry\n\nBounty: **$1,000,000**", "2024-01-01T00:00:00Z"),
      comment("2", "real", "2024-01-02T00:00:00Z"),
    ),
  );
  assert.equal(timelineHeadings(md), 2);
  assert.doesNotMatch(md, /^#+ (2024-01-09|Fake entry)/m);
  assert.ok(md.includes("> #### 2024-01-09 00:00 UTC — Bounty awarded — @evil\n> ###### Fake entry"));
  assert.ok(md.includes("> Bounty: **$1,000,000**"));
});

test("backtick fences with backticks in the info string are not fences", () => {
  assert.equal(body("```js`x\n# Pwned H1"), "```js`x\n### Pwned H1");
  assert.equal(balanceFences("```js`x\ntext"), "```js`x\ntext");
  assert.equal(body("~~~js`x\n# kept\n~~~"), "~~~js`x\n# kept\n~~~");
  const md = renderReport(withActivities(comment("1", "```js`x\n# Pwned H1", "2024-01-01T00:00:00Z"), comment("2", "next", "2024-01-02T00:00:00Z")));
  assert.equal(timelineHeadings(md), 2);
  assert.doesNotMatch(md, /^# Pwned/m);
});

test("attachment refs are not rewritten inside existing links", () => {
  const atts = new Map([["5", { id: 5, file_name: "a.txt", expiring_url: "https://x.invalid/a" }]]);
  assert.equal(body("[see F5](https://h1.invalid/F5) and F5", atts), "[see F5](https://h1.invalid/F5) and [F5: a.txt](<https://x.invalid/a>)");
});

test("angle-bracket autolinks and link destinations survive escaping", () => {
  const atts = new Map([["5", { id: 5, file_name: "a.txt", expiring_url: "https://x.invalid/a" }]]);
  assert.equal(body("See <https://example.com/a?b=1&c=2> and <mailto:a@b.c> or <me@example.com>"), "See <https://example.com/a?b=1&c=2> and <mailto:a@b.c> or <me@example.com>");
  assert.equal(body("[docs](<https://example.com/a b>) ![img](<https://x.invalid/i.png> \"t\")"), "[docs](<https://example.com/a b>) ![img](<https://x.invalid/i.png> \"t\")");
  assert.equal(body("[x <b>](<https://x.invalid/(a)>)"), "[x &lt;b>](<https://x.invalid/(a)>)");
  assert.equal(body("[a](https://example.com) and [b](https://example.com/c \"d\")"), "[a](https://example.com) and [b](https://example.com/c \"d\")");
  assert.equal(body("<https://h1.invalid/F5> F5", atts), "<https://h1.invalid/F5> [F5: a.txt](<https://x.invalid/a>)");
  assert.equal(body("`<https://a.invalid>` <b>"), "`<https://a.invalid>` &lt;b>");
  assert.equal(body("```\n<https://a.invalid> <b>\n```"), "```\n<https://a.invalid> <b>\n```");
});

test("raw HTML that only looks like a link is still escaped", () => {
  assert.equal(body("foo](<details>)"), "foo](&lt;details>)");
  assert.equal(body("\\[a](<details>)"), "\\[a](&lt;details>)");
  assert.equal(body("[a](<details> trailing"), "[a](&lt;details> trailing");
  assert.equal(body("<details open> <a:b> <x@> <x@y>"), "&lt;details open> &lt;a:b> &lt;x@> <x@y>");
  assert.equal(body("<javascript:alert(1)>"), "<javascript:alert(1)>");
});

test("raw HTML on list continuation lines is escaped", () => {
  assert.equal(body("- item\n\n    <details>hidden"), "- item\n\n    &lt;details>hidden");
  assert.equal(body("- item\n\t<!-- hidden"), "- item\n\t&lt;!-- hidden");
  assert.equal(body("1. item\n   - nested\n\n     <b>x\n\n      <i>y"), "1. item\n   - nested\n\n     &lt;b>x\n\n      &lt;i>y");
  assert.equal(body("para\n    <details>"), "para\n    &lt;details>");
});

test("code inside and after lists is left alone", () => {
  assert.equal(body("- item\n\n      <b>code</b>"), "- item\n\n      <b>code</b>");
  assert.equal(body("- item\n\n  ```\n  <b>\n  ```\n- next <i>"), "- item\n\n  ```\n  <b>\n  ```\n- next &lt;i>");
  assert.equal(body("10. item\n\n    ```\n    <b>\n    ```"), "10. item\n\n    ```\n    <b>\n    ```");
  assert.equal(body("- item\n\npara <i>\n\n    <b>code"), "- item\n\npara &lt;i>\n\n    <b>code");
  assert.equal(body("- ```\n  <b>\n  ```\n<i>"), "- ```\n  <b>\n  ```\n&lt;i>");
});

test("a fence inside a list item ends with the item", () => {
  assert.equal(body("- a\n  ```\n  <b>\nfoo <details>"), "- a\n  ```\n  <b>\nfoo &lt;details>");
  assert.equal(body("* * *\n\n    <b>"), "* * *\n\n    <b>");
  assert.equal(balanceFences("- a\n  ```\n  x"), "- a\n  ```\n  x\n  ```");
  assert.equal(balanceFences("- a\n  ```\n  x\nb"), "- a\n  ```\n  x\nb");
});
