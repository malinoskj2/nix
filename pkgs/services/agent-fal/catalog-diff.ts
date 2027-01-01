// Lists fal catalog models without a known price in the broker's table; fal's catalog needs no key.
// node pkgs/services/agent-fal/catalog-diff.ts [category...]   (default: image-to-3d text-to-3d 3d-to-3d)
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

interface Model {
  id: string;
  category: string;
  title: string;
  deprecated: boolean;
  removed: boolean;
  status: string;
}

const catalog = "https://fal.ai/api/models";
const endpointsFile = fileURLToPath(new URL("../../../hosts/common/optional/agent-fal-endpoints.nix", import.meta.url));
const categories = process.argv.length > 2 ? process.argv.slice(2) : ["image-to-3d", "text-to-3d", "3d-to-3d"];

async function page(query: Record<string, string>): Promise<{ items: Model[]; pages: number }> {
  const url = `${catalog}?${new URLSearchParams(query).toString()}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const body = await response.json() as { items?: Model[]; pages?: number };
  return { items: body.items ?? [], pages: body.pages ?? 1 };
}

async function category(name: string): Promise<Model[]> {
  const models: Model[] = [];
  for (let n = 1, pages = 1; n <= pages && n <= 20; n++) {
    const result = await page({ categories: name, limit: "200", page: String(n) });
    models.push(...result.items);
    pages = result.pages;
  }
  return models;
}

const known = Object.keys(JSON.parse(execFileSync("nix", ["eval", "--json", "--file", endpointsFile], { encoding: "utf8" })) as object);
const seen = new Map<string, Model>();
for (const name of categories) for (const model of await category(name)) seen.set(model.id, model);
for (const id of known.filter((id) => !seen.has(id))) {
  const match = (await page({ keywords: id, limit: "50" })).items.find((model) => model.id === id);
  if (match) seen.set(id, match);
}

const flag = (model: Model) => model.removed ? "removed" : model.deprecated ? "deprecated" : model.status !== "public" ? model.status : "";
const missing = [...seen.values()].filter((model) => !known.includes(model.id) && !model.removed)
  .sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
console.log(`Without a known price (${categories.join(", ")}); fal's estimate must price these:`);
for (const model of missing) console.log(`  ${model.id}\t${model.category}\t${model.title}${flag(model) ? `\t[${flag(model)}]` : ""}`);
const stale = known.map((id) => ({ id, model: seen.get(id) })).filter(({ model }) => !model || flag(model));
console.log("Known prices for endpoints fal no longer lists, or deprecated or removed:");
for (const { id, model } of stale) console.log(`  ${id}\t${model ? flag(model) : "not in catalog"}`);
if (stale.length) process.exitCode = 1;
