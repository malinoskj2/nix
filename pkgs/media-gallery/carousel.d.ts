import type { Generation } from './generation.ts';

interface Captioned {
  id: string;
  name: string;
  caption?: string | null;
  note?: string | null;
}

export function defaultView(items: readonly { kind: string }[]): 'carousel' | 'gallery' | undefined;
export function headline(item: Omit<Captioned, 'note'>): string;
export function captionLines(item: { status?: string; ask?: string | null; note?: string | null | undefined }): { label: string; text: string }[];
export function altText(item: Captioned): string;
export function generationText(generation: Generation): string;
export function slideRuns<T extends { section?: string | null }>(
  groups: readonly { key: string; label: string; items: readonly T[] }[], sectionOrder?: readonly string[],
): { group: string; label: string; items: T[] }[];
export function nearbySteps<T extends { id: string }>(items: readonly T[], item: T): string[];
