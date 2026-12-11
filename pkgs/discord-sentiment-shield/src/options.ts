import { decide } from "./decide.ts";
import { scorer } from "./scoring/default.ts";
import { SETTINGS_KEY, normalizeSettings, parseUserIds, toxicity, type Settings } from "./settings.ts";

type ListName = "block" | "hide" | "shield";
const LISTS: readonly ListName[] = ["block", "hide", "shield"];
const CUTOFF_KEY = { hide: "hideCutoff", shield: "shieldCutoff" } as const;
const TITLES: Record<ListName, string> = { block: "Block", hide: "Hide", shield: "Shield" };

let settings: Settings = normalizeSettings(undefined);

async function save(next: Settings): Promise<void> {
  settings = next;
  render();
  await browser.storage.local.set({ [SETTINGS_KEY]: next });
}

function section(list: ListName): HTMLElement {
  return document.querySelector<HTMLElement>(`section[data-list="${list}"]`)!;
}

function render(): void {
  for (const list of LISTS) {
    const ul = section(list).querySelector("ul.ids")!;
    ul.replaceChildren(
      ...settings[list].map((id) => {
        const li = document.createElement("li");
        const code = document.createElement("span");
        code.textContent = id;
        li.append(code);
        const others = LISTS.filter((other) => other !== list && settings[other].includes(id));
        if (others.length > 0) {
          const also = document.createElement("span");
          also.className = "also";
          also.textContent = `also in ${others.map((o) => TITLES[o]).join(", ")}`;
          li.append(also);
        }
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove ${id} from ${TITLES[list]}`);
        remove.addEventListener("click", () => {
          void save({ ...settings, [list]: settings[list].filter((x) => x !== id) });
        });
        li.append(remove);
        return li;
      }),
    );
    if (list !== "block") {
      const value = toxicity(settings[CUTOFF_KEY[list]]);
      const range = document.getElementById(`${list}-cutoff`) as HTMLInputElement;
      const number = document.getElementById(`${list}-cutoff-number`) as HTMLInputElement;
      range.value = String(value);
      if (document.activeElement !== number) number.value = value.toFixed(2);
    }
  }
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="block-style"]')) {
    radio.checked = radio.value === settings.blockStyle;
  }
  renderTester();
}

function renderTester(): void {
  const input = document.getElementById("tester-input") as HTMLTextAreaElement;
  const output = document.getElementById("tester-output")!;
  const text = input.value.trim();
  if (text === "") {
    output.textContent = "";
    return;
  }
  const score = scorer.score(text);
  const onHide = decide({ ...settings, block: [], hide: ["0"], shield: [] }, "0", score).action;
  const onShield = decide({ ...settings, block: [], hide: [], shield: ["0"] }, "0", score).action;
  output.textContent =
    `Toxicity ${toxicity(score).toFixed(2)}. From a Hide user: ${onHide === "block" ? "blocked" : "shown"}. ` +
    `From a Shield user: ${onShield === "shield" ? "blurred" : "shown"}.`;
}

function wire(): void {
  for (const list of LISTS) {
    const root = section(list);
    const form = root.querySelector("form")!;
    const input = form.querySelector("input")!;
    const error = root.querySelector(".error")!;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const { ids, invalid } = parseUserIds(input.value);
      error.textContent =
        invalid.length > 0 ? `Not a Discord user ID (17–20 digits): ${invalid.join(", ")}` : "";
      if (ids.length === 0) return;
      input.value = invalid.join(" ");
      void save({ ...settings, [list]: [...new Set([...settings[list], ...ids])] });
    });

    if (list === "block") continue;
    const key = CUTOFF_KEY[list];
    const range = document.getElementById(`${list}-cutoff`) as HTMLInputElement;
    const number = document.getElementById(`${list}-cutoff-number`) as HTMLInputElement;
    const update = (raw: string): void => {
      const value = Number.parseFloat(raw);
      if (!Number.isFinite(value)) return;
      const shown = Math.max(-1, Math.min(1, Math.round(value * 100) / 100));
      void save({ ...settings, [key]: toxicity(shown) });
    };
    range.addEventListener("input", () => update(range.value));
    number.addEventListener("input", () => update(number.value));
    number.addEventListener("change", () => render());
  }
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="block-style"]')) {
    radio.addEventListener("change", () => {
      if (radio.checked) void save({ ...settings, blockStyle: radio.value === "blur" ? "blur" : "notice" });
    });
  }
  document.getElementById("tester-input")!.addEventListener("input", renderTester);

  browser.storage.onChanged.addListener((changes, area) => {
    const change = changes[SETTINGS_KEY];
    if (area !== "local" || change === undefined) return;
    settings = normalizeSettings(change.newValue);
    render();
  });
}

async function main(): Promise<void> {
  wire();
  const stored = await browser.storage.local.get(SETTINGS_KEY);
  settings = normalizeSettings(stored[SETTINGS_KEY]);
  render();
}

void main();
