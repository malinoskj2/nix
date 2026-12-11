import { readFileSync } from "node:fs";

export type Label = "hostile" | "neutral" | "supportive";

export interface Line {
  label: Label;
  text: string;
}

export const corpus: readonly Line[] = readFileSync(new URL("fixtures/chat-corpus.tsv", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"))
  .map((line) => {
    const [label, text] = line.split("\t");
    if ((label !== "hostile" && label !== "neutral" && label !== "supportive") || !text) {
      throw new Error(`bad corpus line: ${line}`);
    }
    return { label, text };
  });

export interface Metrics {
  precision: number;
  recall: number;
  flagged: number;
  falsePositives: Line[];
  missed: Line[];
}

// A line is flagged when it scores strictly below the cutoff, as decide() acts on it. Hostile
// lines are the positives.
export function metrics(score: (text: string) => number, cutoff: number): Metrics {
  const falsePositives: Line[] = [];
  const missed: Line[] = [];
  let truePositives = 0;
  for (const line of corpus) {
    const flagged = score(line.text) < cutoff;
    if (line.label === "hostile") {
      if (flagged) truePositives++;
      else missed.push(line);
    } else if (flagged) {
      falsePositives.push(line);
    }
  }
  const flagged = truePositives + falsePositives.length;
  const hostile = truePositives + missed.length;
  return {
    precision: flagged === 0 ? 1 : truePositives / flagged,
    recall: hostile === 0 ? 1 : truePositives / hostile,
    flagged,
    falsePositives,
    missed,
  };
}
