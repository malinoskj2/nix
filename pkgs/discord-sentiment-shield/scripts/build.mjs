import { build } from "esbuild";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

// The content script parses the lexicon on every Discord load; drop VADER's per-rater columns.
const lexiconText = {
  name: "lexicon-text",
  setup(b) {
    b.onLoad({ filter: /vader_lexicon\.txt$/ }, async (args) => {
      const text = await readFile(args.path, "utf8");
      const slim = text
        .split("\n")
        .map((line) => line.split("\t").slice(0, 2).join("\t"))
        .join("\n");
      return { contents: slim, loader: "text" };
    });
  },
};

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: { content: "src/content.ts", options: "src/options.ts" },
  absWorkingDir: root,
  bundle: true,
  format: "iife",
  target: "firefox128",
  outdir: out,
  loader: { ".txt": "text" },
  plugins: [lexiconText],
  legalComments: "none",
  logLevel: "warning",
});

for (const file of ["content.css", "options.html", "options.css", "icon.svg"]) {
  await copyFile(join(root, "static", file), join(out, file));
}
await copyFile(join(root, "vendor/vader/LICENSE"), join(out, "LICENSE-VADER"));
const manifest = await readFile(join(root, "static/manifest.json"), "utf8");
await writeFile(join(out, "manifest.json"), manifest.replace("@version@", version));
