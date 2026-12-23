import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

// The runner drops a step's error annotations after the tenth and cuts each at 4096 characters.
const MAX_ANNOTATIONS = 10;
const MAX_MESSAGE = 4000;
const LOG_LINES = 60;
const MAX_LINE = 300;

type Failure = { drv: string | undefined; lines: string[] };

const isDerivationFailure = (failure: Failure): failure is Failure & { drv: string } =>
  failure.drv !== undefined;

// Annotations are public, unlike the log. The runner already masks its own secrets in them.
const clean = (text: string): string =>
  text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\b(gh[a-z]_|github_pat_)\w+/g, "***")
    .replace(/(access-tokens|authorization)(\s*[=:]).*/gi, "$1$2 ***");

const escapeData = (text: string): string =>
  text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

const annotate = (title: string, text: string): void => {
  const property = escapeData(title).replace(/:/g, "%3A").replace(/,/g, "%2C");
  console.log(`::error title=${property}::${escapeData(clean(text).trimEnd().slice(-MAX_MESSAGE))}`);
};

const tail = (lines: string[]): string =>
  lines
    .slice(-LOG_LINES)
    .map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line))
    .join("\n");

const reason = (lines: string[]): string => {
  const details = lines.findIndex((line) => /^\s+(Output paths|Last \d+ log lines):/.test(line));
  return tail(details < 0 ? lines : lines.slice(0, details)).trimEnd();
};

const derivationName = (drv: string): string => drv.replace(/^\/nix\/store\/\w{32}-|\.drv$/g, "");

const buildLog = (drv: string): string => {
  const { status, stdout } = spawnSync("nix", ["log", drv], {
    encoding: "utf8",
    maxBuffer: 2 ** 30,
  });
  return status === 0 ? tail(stdout.trimEnd().split("\n")) : "";
};

const args = process.argv.slice(2);
const child = spawn("nix", args, { stdio: ["ignore", "inherit", "pipe"] });
const exited = new Promise<number>((resolve, reject) => {
  child.on("error", reject);
  child.on("close", (code) => resolve(code ?? 1));
});

// Nix prints each error unindented and its details indented; build output has a "name> " prefix.
const failures: Failure[] = [];
let inError = false;
for await (const line of createInterface({ input: child.stderr, crlfDelay: Infinity })) {
  process.stderr.write(`${line}\n`);
  const plain = clean(line);
  if (plain.startsWith("error:")) {
    const drv = /'(\/nix\/store\/[^']+\.drv)'/.exec(plain)?.[1];
    failures.push({ drv, lines: [plain] });
    inError = true;
  } else if (inError && (plain === "" || plain.startsWith(" "))) {
    failures.at(-1)?.lines.push(plain);
  } else {
    inError = false;
  }
}
const status = await exited;

if (status !== 0) {
  const root = failures.filter(
    ({ lines }) => !lines.some((line) => /^\s*Reason: \d+ dependenc(y|ies) failed/.test(line)),
  );
  const derivations = [
    ...new Map(root.filter(isDerivationFailure).map((failure) => [failure.drv, failure])).values(),
  ];
  const shown =
    derivations.length > MAX_ANNOTATIONS ? derivations.slice(0, MAX_ANNOTATIONS - 1) : derivations;
  for (const { drv, lines } of shown) {
    const log = buildLog(drv);
    annotate(derivationName(drv), log === "" ? lines.join("\n") : `${reason(lines)}\n\n${log}`);
  }
  const rest = derivations.slice(shown.length);
  if (rest.length > 0) {
    annotate(
      `${rest.length} more failed derivations`,
      rest.map(({ drv }) => derivationName(drv)).join("\n"),
    );
  }
  if (derivations.length === 0) {
    const last = (root.at(-1) ?? failures.at(-1))?.lines ?? ["no error message on stderr"];
    annotate(`nix ${args.slice(0, 2).join(" ")} failed`, tail(last));
  }
}
process.exitCode = status;
