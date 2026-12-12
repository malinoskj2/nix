import type { Shape } from './annotations.ts';

export function draftKey(item: { id: string; rev: string; comment: string; shapes: readonly Shape[] }): string;
