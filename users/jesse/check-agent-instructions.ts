import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

interface SplitFiles {
  context: string;
  rules: Record<string, string>;
}

interface ProfileSpec {
  isHome: boolean;
  personal: boolean;
  claude: SplitFiles;
  codex: string;
  antigravity?: SplitFiles;
  grok?: SplitFiles;
  opencode?: string;
  sandbox?: string;
  sandboxAntigravityDir?: string;
}

interface Manifest {
  rulesDir: string;
  profiles: Record<string, ProfileSpec>;
}

interface NamedFile {
  label: string;
  content: string;
}

interface SectionHeading {
  section: string;
  heading: string;
}

interface ParsedMarkdown {
  h1: string[];
  h2BySection: SectionHeading[];
  substantialLines: string[];
  hasFrontmatterFence: boolean;
}

interface EffectiveSetOptions {
  allowFrontmatterInRules: boolean;
  expectedHeadings: string[];
  forbiddenHeadings: string[];
  expectClaudeOnly: boolean;
  expectCodexOnly: boolean;
}

interface HarnessVariantSpec {
  label: string;
  files: NamedFile[];
  options: EffectiveSetOptions;
  sandboxFiles: NamedFile[] | null;
}

const ANTIGRAVITY_RULE_HEADER = "---\ntrigger: always_on\n---\n";
const ANTIGRAVITY_MAX_FILE_BYTES = 24_000 - ANTIGRAVITY_RULE_HEADER.length;
const ANTIGRAVITY_CONSERVATIVE_TOTAL_BYTES = 76_000;

const COMMON_HEADINGS = [
  "Global instructions",
  "Worktrees",
  "Agent team",
  "Cargo",
  "Dev bin",
  "Documentation",
  "Pushing",
  "Languages",
  "Local models",
  "Images and videos",
  "Nix commands",
  "Display",
  "Sandbox preview sites",
  "Tool output",
] as const;

const HOME_ONLY_HEADINGS = [
  "Agent GitHub",
  "Agent mail",
  "fal.ai",
  "Games",
  "Host switching",
  "Restarting Orca",
] as const;

const PERSONAL_ONLY_HEADINGS = ["Reverse engineering"] as const;

const REQUIRED_SHARED_SNIPPETS = [
  "OS: NixOS with flakes",
  "Prefer editing existing files over creating new ones",
  "Avoid long-running benchmarks unless Jesse explicitly requests them or the task is specifically about performance.",
  "Avoid routine full test suites expected to take 5 minutes or more, including at handoff.",
  "Targeted tests are welcome at agent discretion; the 5-minute threshold applies only to full test suites.",
  "Still run benchmarks or full suites when Jesse explicitly requests them, and preserve mandatory automated landing checks.",
  "No comments unless the why is non-obvious.",
  "CARGO_TARGET_DIR=",
  "default all new coding and non-coding workers to `--agent codex --model gpt-6.3-astra`",
  "Pass `--effort medium` for routine tasks, `--effort high` for complex tasks and `--effort xhigh` for difficult tasks.",
  "Coordinators run `ai-usage` before each launch, on each work wake and at checkpoints.",
  "If any Codex window is at least 85% used, launch workers with `--agent claude --model 'claude-opus-5-6[1m]'`",
  "in their existing worktrees only after confirming each worker stopped",
  "After reset, default new work to Astra once all Codex windows are below 85%.",
  "Make raster pictures, including edits and style references, with Antigravity (`agy`) through the `neon-image` skill first.",
  "Only when agy refuses with `RESOURCE_EXHAUSTED`, use Codex",
  "Report any other agy failure without switching.",
  "Use fal or any other paid generator only when Jesse explicitly requests it.",
  "Read `agent-team` before routing",
  "Specialist handoffs are opt-in.",
  "only when Jesse explicitly asks for that discipline's help",
  "Ordinary work, including implementation, landing, fixes and coordination, sends no specialist request",
  "A request for one discipline goes only to that discipline's bot",
  "every mandatory automated check, landing gate and approval boundary still applies",
  "Only Tohru has agent authority to merge nix `main`, switch hosts, and push tohru `main`.",
] as const;

const FORBIDDEN_SHARED_SNIPPETS = [
  "gpt-6.2-sol",
  "gpt-6-luna",
  "tools/recording",
  "game-stream start",
  "requests reviews and tests",
  "request code review first",
  "Request design review for visual changes",
  "Request testing for user-facing behavior",
  "Research that isn't tied to building something goes to her",
] as const;

const CLAUDE_ONLY_MARKER = "Never use Fable for subagents";
const CODEX_ONLY_MARKERS = [
  "request_user_input_async",
  "Codex code-mode",
  "tty: true",
  "setsid -f",
  "unexpected exit 143",
] as const;

const failures: string[] = [];

function fail(message: string): void {
  failures.push(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`invalid manifest: expected string for ${label}`);
  }
  return value;
}

function expectOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, label);
}

function expectBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`invalid manifest: expected boolean for ${label}`);
  }
  return value;
}

function parseStringRecord(value: unknown, label: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new TypeError(`invalid manifest: expected object for ${label}`);
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = expectString(entry, `${label}.${key}`);
  }
  return result;
}

function parseSplitFiles(value: unknown, label: string): SplitFiles {
  if (!isRecord(value)) {
    throw new TypeError(`invalid manifest: expected split-file object for ${label}`);
  }
  return {
    context: expectString(value["context"], `${label}.context`),
    rules: parseStringRecord(value["rules"], `${label}.rules`),
  };
}

function parseProfileSpec(value: unknown, name: string): ProfileSpec {
  if (!isRecord(value)) {
    throw new TypeError(`invalid manifest: expected profile object for ${name}`);
  }
  const antigravityRaw = value["antigravity"];
  const grokRaw = value["grok"];
  return {
    isHome: expectBoolean(value["isHome"], `${name}.isHome`),
    personal: expectBoolean(value["personal"], `${name}.personal`),
    claude: parseSplitFiles(value["claude"], `${name}.claude`),
    codex: expectString(value["codex"], `${name}.codex`),
    antigravity:
      antigravityRaw === undefined
        ? undefined
        : parseSplitFiles(antigravityRaw, `${name}.antigravity`),
    grok: grokRaw === undefined ? undefined : parseSplitFiles(grokRaw, `${name}.grok`),
    opencode: expectOptionalString(value["opencode"], `${name}.opencode`),
    sandbox: expectOptionalString(value["sandbox"], `${name}.sandbox`),
    sandboxAntigravityDir: expectOptionalString(
      value["sandboxAntigravityDir"],
      `${name}.sandboxAntigravityDir`,
    ),
  };
}

function parseManifest(raw: unknown): Manifest {
  if (!isRecord(raw) || !isRecord(raw["profiles"])) {
    throw new TypeError("invalid manifest: expected top-level object with profiles");
  }
  const profiles: Record<string, ProfileSpec> = {};
  for (const [name, entry] of Object.entries(raw["profiles"])) {
    profiles[name] = parseProfileSpec(entry, name);
  }
  return {
    rulesDir: expectString(raw["rulesDir"], "rulesDir"),
    profiles,
  };
}

function stripLeadingFrontmatter(content: string): {
  frontmatter: string | null;
  body: string;
} {
  const lines = content.split("\n");
  if (lines[0] !== "---") {
    return { frontmatter: null, body: content };
  }
  const closingIndex = lines.indexOf("---", 1);
  if (closingIndex === -1) {
    return { frontmatter: null, body: content };
  }
  return {
    frontmatter: lines.slice(1, closingIndex).join("\n"),
    body: lines.slice(closingIndex + 1).join("\n"),
  };
}

function recordLine(
  rawLine: string,
  state: {
    currentH1: string;
    h1: string[];
    h2BySection: SectionHeading[];
    substantialLines: string[];
    hasFrontmatterFence: boolean;
  },
): void {
  const trimmed = rawLine.trim();
  if (trimmed === "---") {
    state.hasFrontmatterFence = true;
  }
  if (rawLine.startsWith("# ")) {
    state.currentH1 = rawLine.slice(2).trim();
    state.h1.push(state.currentH1);
    return;
  }
  if (rawLine.startsWith("## ")) {
    state.h2BySection.push({ section: state.currentH1, heading: rawLine.slice(3).trim() });
    return;
  }
  const normalized = trimmed.replaceAll(/\s+/g, " ");
  if (normalized.length >= 60 && !normalized.startsWith("|")) {
    state.substantialLines.push(normalized);
  }
}

function parseMarkdown(content: string, allowLeadingFrontmatter: boolean): ParsedMarkdown {
  const { body } = allowLeadingFrontmatter ? stripLeadingFrontmatter(content) : { body: content };
  const state = {
    currentH1: "(root)",
    h1: [] as string[],
    h2BySection: [] as SectionHeading[],
    substantialLines: [] as string[],
    hasFrontmatterFence: false,
  };
  let inFence = false;

  for (const rawLine of body.split("\n")) {
    if (rawLine.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      recordLine(rawLine, state);
    }
  }

  return {
    h1: state.h1,
    h2BySection: state.h2BySection,
    substantialLines: state.substantialLines,
    hasFrontmatterFence: state.hasFrontmatterFence,
  };
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  for (;;) {
    const idx = text.indexOf(needle, offset);
    if (idx === -1) {
      return count;
    }
    count += 1;
    offset = idx + needle.length;
  }
}

function recordUnique(
  seen: Map<string, string>,
  key: string,
  label: string,
  onDuplicate: (previous: string) => void,
): void {
  const previous = seen.get(key);
  if (previous !== undefined) {
    onDuplicate(previous);
  } else {
    seen.set(key, label);
  }
}

function collectFileIndexes(
  setName: string,
  files: NamedFile[],
  allowFrontmatterInRules: boolean,
): Map<string, string[]> {
  const h1Counts = new Map<string, string[]>();
  const h2Seen = new Map<string, string>();
  const lineSeen = new Map<string, string>();

  for (const file of files) {
    const allowFrontmatter = allowFrontmatterInRules && file.label.includes(".claude/rules/");
    const parsed = parseMarkdown(file.content, allowFrontmatter);

    if (!allowFrontmatter && parsed.hasFrontmatterFence) {
      fail(`${setName}: unexpected YAML frontmatter delimiter '---' in ${file.label}`);
    }

    for (const heading of parsed.h1) {
      const locations = h1Counts.get(heading) ?? [];
      locations.push(file.label);
      h1Counts.set(heading, locations);
    }

    for (const entry of parsed.h2BySection) {
      recordUnique(h2Seen, `${entry.section} :: ${entry.heading}`, file.label, (previous) => {
        fail(
          `${setName}: duplicate '## ${entry.heading}' under '# ${entry.section}' (${previous} and ${file.label})`,
        );
      });
    }

    for (const line of parsed.substantialLines) {
      recordUnique(lineSeen, line, file.label, (previous) => {
        fail(
          `${setName}: duplicate instruction line in ${previous} and ${file.label}: ${line.slice(0, 90)}`,
        );
      });
    }
  }

  return h1Counts;
}

function checkHeadings(
  setName: string,
  h1Counts: Map<string, string[]>,
  expectedHeadings: string[],
  forbiddenHeadings: string[],
): void {
  for (const [heading, locations] of h1Counts.entries()) {
    if (locations.length > 1) {
      fail(`${setName}: duplicate top-level '# ${heading}' across ${locations.join(", ")}`);
    }
  }
  for (const heading of expectedHeadings) {
    if (!h1Counts.has(heading)) {
      fail(`${setName}: missing expected '# ${heading}'`);
    }
  }
  for (const heading of forbiddenHeadings) {
    const locations = h1Counts.get(heading);
    if (locations !== undefined) {
      fail(`${setName}: unexpected '# ${heading}' in ${locations.join(", ")}`);
    }
  }
}

function checkSnippetsAndHarnessMarkers(
  setName: string,
  combined: string,
  expectClaudeOnly: boolean,
  expectCodexOnly: boolean,
): void {
  for (const snippet of REQUIRED_SHARED_SNIPPETS) {
    const count = countOccurrences(combined, snippet);
    if (count !== 1) {
      fail(`${setName}: expected shared snippet once, found ${String(count)}: ${snippet}`);
    }
  }
  for (const snippet of FORBIDDEN_SHARED_SNIPPETS) {
    if (combined.includes(snippet)) {
      fail(`${setName}: unexpected global instruction: ${snippet}`);
    }
  }

  const expectedClaudeCount = expectClaudeOnly ? 1 : 0;
  const claudeMarkerCount = countOccurrences(combined, CLAUDE_ONLY_MARKER);
  if (claudeMarkerCount !== expectedClaudeCount) {
    fail(
      `${setName}: expected Claude-only subagent rule ${String(expectedClaudeCount)} time(s), found ${String(claudeMarkerCount)}`,
    );
  }

  const expectedCodexCount = expectCodexOnly ? 1 : 0;
  for (const marker of CODEX_ONLY_MARKERS) {
    const count = countOccurrences(combined, marker);
    if (count !== expectedCodexCount) {
      fail(
        `${setName}: expected Codex-only rule '${marker}' ${String(expectedCodexCount)} time(s), found ${String(count)}`,
      );
    }
  }
}

function checkEffectiveSet(
  setName: string,
  files: NamedFile[],
  options: EffectiveSetOptions,
): void {
  const h1Counts = collectFileIndexes(setName, files, options.allowFrontmatterInRules);
  checkHeadings(setName, h1Counts, options.expectedHeadings, options.forbiddenHeadings);
  const combined = files.map((file) => file.content).join("\n\n");
  checkSnippetsAndHarnessMarkers(
    setName,
    combined,
    options.expectClaudeOnly,
    options.expectCodexOnly,
  );
}

function readNamedFile(label: string, path: string): NamedFile {
  return { label, content: readFileSync(path, "utf8") };
}

function readSplitFiles(contextLabel: string, spec: SplitFiles): {
  context: NamedFile;
  rules: NamedFile[];
} {
  return {
    context: readNamedFile(contextLabel, spec.context),
    rules: Object.entries(spec.rules)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([label, path]) => readNamedFile(label, path)),
  };
}

function readDirectoryMarkdown(dir: string, labelPrefix: string): NamedFile[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => readNamedFile(`${labelPrefix}/${name}`, join(dir, name)));
}

function checkClaudeLayout(
  profileName: string,
  claudeContext: NamedFile,
  claudeRules: NamedFile[],
): void {
  const contextParsed = parseMarkdown(claudeContext.content, false);
  if (contextParsed.h1.length !== 1 || contextParsed.h1[0] !== "Global instructions") {
    fail(
      `${profileName}/claude: .claude/CLAUDE.md should contain only '# Global instructions', got ${JSON.stringify(contextParsed.h1)}`,
    );
  }
  const rustRule = claudeRules.find((file) => file.label === ".claude/rules/rust.md");
  if (rustRule === undefined) {
    fail(`${profileName}/claude: missing split rule .claude/rules/rust.md`);
    return;
  }
  const { frontmatter } = stripLeadingFrontmatter(rustRule.content);
  if (
    frontmatter === null ||
    !frontmatter.includes("**/Cargo.toml") ||
    !frontmatter.includes("**/*.rs")
  ) {
    fail(`${profileName}/claude: .claude/rules/rust.md lost its Cargo/Rust paths frontmatter`);
  }
}

function withoutAntigravityHeader(profileName: string, file: NamedFile): NamedFile {
  if (!file.content.startsWith(ANTIGRAVITY_RULE_HEADER)) {
    fail(`${profileName}/antigravity: ${file.label} lacks 'trigger: always_on', so agy skips it`);
    return file;
  }
  return { ...file, content: file.content.slice(ANTIGRAVITY_RULE_HEADER.length) };
}

function checkAntigravityLimits(
  profileName: string,
  hostFiles: NamedFile[],
  sandboxSplitFiles: NamedFile[] | null,
  monolithicSandbox: NamedFile | null,
): void {
  const context = hostFiles[0];
  if (context !== undefined) {
    const contextParsed = parseMarkdown(context.content, false);
    if (contextParsed.h1.length !== 1 || contextParsed.h1[0] !== "Global instructions") {
      fail(
        `${profileName}/antigravity: .gemini/GEMINI.md should contain only '# Global instructions', got ${JSON.stringify(contextParsed.h1)}`,
      );
    }
  }

  const allFiles = sandboxSplitFiles === null ? hostFiles : [...hostFiles, ...sandboxSplitFiles];
  let totalBytes = 0;
  for (const file of allFiles) {
    const bytes = Buffer.byteLength(file.content, "utf8");
    totalBytes += bytes;
    if (bytes > ANTIGRAVITY_MAX_FILE_BYTES) {
      fail(
        `${profileName}/antigravity: ${file.label} is ${String(bytes)} bytes, exceeding Antigravity's ${String(ANTIGRAVITY_MAX_FILE_BYTES)}-byte per-file truncation cap`,
      );
    }
  }
  if (totalBytes > ANTIGRAVITY_CONSERVATIVE_TOTAL_BYTES) {
    fail(
      `${profileName}/antigravity: combined rules are ${String(totalBytes)} bytes, risking Antigravity's 20,000-token defaultRulesBudget`,
    );
  }

  if (sandboxSplitFiles !== null && monolithicSandbox !== null) {
    const rejoined = `${sandboxSplitFiles.map((file) => file.content.trimEnd()).join("\n\n")}\n`;
    if (rejoined !== monolithicSandbox.content) {
      fail(
        `${profileName}/antigravity: split sandbox rules do not reconstruct agent-sandbox-instructions.md verbatim`,
      );
    }
  }
}

function checkSandboxStandalone(profileName: string, isHome: boolean, sandboxFile: NamedFile): void {
  const sandboxParsed = parseMarkdown(sandboxFile.content, false);
  if (sandboxParsed.h1.length !== 1 || sandboxParsed.h1[0] !== "Sandbox") {
    fail(
      `${profileName}/sandbox: standalone instructions should contain only '# Sandbox', got ${JSON.stringify(sandboxParsed.h1)}`,
    );
  }
  const sandboxH2 = new Set(sandboxParsed.h2BySection.map((entry) => entry.heading));
  const homeSections = ["Bot credentials", "Unreal Engine", "s&box", "Local model storage"];
  const expected = isHome ? homeSections : ["This host"];
  const forbidden = isHome ? ["This host"] : homeSections;
  for (const heading of expected) {
    if (!sandboxH2.has(heading)) {
      fail(`${profileName}/sandbox: missing '## ${heading}'`);
    }
  }
  for (const heading of forbidden) {
    if (sandboxH2.has(heading)) {
      fail(`${profileName}/sandbox: unexpected '## ${heading}'`);
    }
  }
}

function checkHarnessVariant(variant: HarnessVariantSpec): void {
  checkEffectiveSet(variant.label, variant.files, {
    ...variant.options,
    forbiddenHeadings: [...variant.options.forbiddenHeadings, "Sandbox"],
  });
  if (variant.sandboxFiles !== null) {
    checkEffectiveSet(`${variant.label}+sandbox`, [...variant.files, ...variant.sandboxFiles], {
      ...variant.options,
      expectedHeadings: [...variant.options.expectedHeadings, "Sandbox"],
    });
  }
}

function checkProfile(profileName: string, spec: ProfileSpec): void {
  const expectedHostHeadings: string[] = [
    ...COMMON_HEADINGS,
    ...(spec.isHome ? HOME_ONLY_HEADINGS : []),
    ...(spec.personal ? PERSONAL_ONLY_HEADINGS : []),
  ];
  const forbiddenHostHeadings: string[] = [
    ...(spec.isHome ? [] : HOME_ONLY_HEADINGS),
    ...(spec.personal ? [] : PERSONAL_ONLY_HEADINGS),
  ];

  const claude = readSplitFiles(".claude/CLAUDE.md", spec.claude);
  checkClaudeLayout(profileName, claude.context, claude.rules);

  const sandboxFile =
    spec.sandbox !== undefined
      ? readNamedFile("agent-sandbox-instructions.md", spec.sandbox)
      : null;
  if (sandboxFile !== null) {
    checkSandboxStandalone(profileName, spec.isHome, sandboxFile);
  }

  checkHarnessVariant({
    label: `${profileName}/claude`,
    files: [claude.context, ...claude.rules],
    options: {
      allowFrontmatterInRules: true,
      expectedHeadings: expectedHostHeadings,
      forbiddenHeadings: [...forbiddenHostHeadings, "Codex"],
      expectClaudeOnly: true,
      expectCodexOnly: false,
    },
    sandboxFiles: sandboxFile === null ? null : [sandboxFile],
  });

  checkHarnessVariant({
    label: `${profileName}/codex`,
    files: [readNamedFile(".codex/AGENTS.md", spec.codex)],
    options: {
      allowFrontmatterInRules: false,
      expectedHeadings: [...expectedHostHeadings, "Codex"],
      forbiddenHeadings: forbiddenHostHeadings,
      expectClaudeOnly: false,
      expectCodexOnly: true,
    },
    sandboxFiles: sandboxFile === null ? null : [sandboxFile],
  });

  if (spec.antigravity !== undefined) {
    const agy = readSplitFiles(".gemini/GEMINI.md", spec.antigravity);
    const withoutHeader = (file: NamedFile): NamedFile =>
      withoutAntigravityHeader(profileName, file);
    const agyHostFiles = [agy.context, ...agy.rules.map(withoutHeader)];
    const agySandboxFiles =
      spec.sandboxAntigravityDir !== undefined
        ? readDirectoryMarkdown(spec.sandboxAntigravityDir, ".gemini/config/rules").map(
            withoutHeader,
          )
        : null;
    checkAntigravityLimits(profileName, agyHostFiles, agySandboxFiles, sandboxFile);
    checkHarnessVariant({
      label: `${profileName}/antigravity`,
      files: agyHostFiles,
      options: {
        allowFrontmatterInRules: false,
        expectedHeadings: expectedHostHeadings,
        forbiddenHeadings: [...forbiddenHostHeadings, "Codex"],
        expectClaudeOnly: false,
        expectCodexOnly: false,
      },
      sandboxFiles: agySandboxFiles,
    });
  }

  if (spec.grok !== undefined) {
    const grok = readSplitFiles(".grok/AGENTS.md", spec.grok);
    checkHarnessVariant({
      label: `${profileName}/grok`,
      files: [grok.context, ...grok.rules],
      options: {
        allowFrontmatterInRules: false,
        expectedHeadings: expectedHostHeadings,
        forbiddenHeadings: [...forbiddenHostHeadings, "Codex"],
        expectClaudeOnly: false,
        expectCodexOnly: false,
      },
      sandboxFiles: sandboxFile === null ? null : [sandboxFile],
    });
  }

  if (spec.opencode !== undefined) {
    checkHarnessVariant({
      label: `${profileName}/opencode`,
      files: [readNamedFile(".config/opencode/AGENTS.md", spec.opencode)],
      options: {
        allowFrontmatterInRules: false,
        expectedHeadings: expectedHostHeadings,
        forbiddenHeadings: [...forbiddenHostHeadings, "Codex"],
        expectClaudeOnly: false,
        expectCodexOnly: false,
      },
      sandboxFiles: sandboxFile === null ? null : [sandboxFile],
    });
  }
}

function main(): void {
  const manifestPath = process.argv[2];
  if (manifestPath === undefined) {
    console.error("usage: check-agent-instructions.ts <manifest.json>");
    process.exit(2);
  }
  const manifest = parseManifest(JSON.parse(readFileSync(manifestPath, "utf8")));

  const ruleFilesOnDisk = readdirSync(manifest.rulesDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  const homeSpec = manifest.profiles["home"];
  if (homeSpec === undefined) {
    fail("manifest is missing required 'home' profile");
  } else {
    const wiredRuleNames = new Set(Object.keys(homeSpec.claude.rules).map((path) => basename(path)));
    for (const file of ruleFilesOnDisk) {
      if (!wiredRuleNames.has(file)) {
        fail(`unregistered rule file in users/jesse/claude/rules/: ${file}`);
      }
    }
  }

  for (const [profileName, spec] of Object.entries(manifest.profiles)) {
    checkProfile(profileName, spec);
  }

  if (failures.length > 0) {
    console.error(`agent instruction checks failed (${String(failures.length)}):`);
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }

  process.stdout.write(
    `agent instruction checks passed (${String(Object.keys(manifest.profiles).length)} profiles, ${String(ruleFilesOnDisk.length)} rule files)\n`,
  );
}

main();
