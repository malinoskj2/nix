import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ApprovedRoots, readChecked } from './approval.ts';
import { config, GalleryError } from './config.ts';
import { json, parseJson } from './json.ts';
import { expandUser, isRecord, isSystemError, resolvedPath } from './manifest.ts';
import { contentType } from './media.ts';
import { galleryFolders } from './publishing.ts';

interface Entry {
  file: string;
  dir: string;
}

function listed(directory: string): string[] {
  try {
    return readdirSync(directory).filter(name => name.endsWith('.json')).sort().map(name => join(directory, name));
  } catch (error) {
    if (isSystemError(error)) return [];
    throw error;
  }
}

function parsed(path: string): Record<string, unknown> | undefined {
  try {
    const value = parseJson(readChecked(path) ?? 'null');
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (isSystemError(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function realPath(path: string): string {
  try {
    return resolvedPath(path);
  } catch {
    return path;
  }
}

// Agents choose these paths, so print them escaped.
function report(kind: string, source: string, detail: string): void {
  process.stdout.write(`${kind}\t${json(source)}\t${detail}\n`);
}

function located(path: string): string {
  const real = realPath(path);
  return real === path ? json(path) : `${json(path)} -> ${json(real)}`;
}

function auditItems(manifest: string, dir: string, approved: ApprovedRoots): { items: number; findings: number } | undefined {
  const data = parsed(manifest);
  if (!data || !Array.isArray(data['items'])) return undefined;
  // A gallery outside the roots is already a finding; its items are still compared with its own project.
  const folder = approved.folderFor(dir) ?? new ApprovedRoots(['/']).folderFor(dir);
  let findings = 0;
  for (const item of data['items'] as unknown[]) {
    const path = isRecord(item) ? item['path'] : undefined;
    if (!isRecord(item) || typeof path !== 'string') continue;
    const label = `#${typeof item['id'] === 'string' ? json(item['id']) : '?'}`;
    if (folder?.contains(realPath(path)) !== true) report('item outside', manifest, `${label} ${located(path)}`);
    else if (!/^(?:image|video)\//u.test(contentType(realPath(path)))) report('item not media', manifest, `${label} ${located(path)}`);
    else continue;
    findings += 1;
  }
  return { items: data['items'].length, findings };
}

function auditRegistry(entries: Entry[], approved: ApprovedRoots): number {
  let findings = 0;
  for (const { file, dir } of entries) {
    if (approved.folderFor(realPath(dir))) continue;
    report('gallery outside', file, located(dir));
    findings += 1;
  }
  return findings;
}

export function audit(roots: string[], archive: string | undefined): void {
  if (roots.length === 0) throw new GalleryError('name the hub\'s roots with --discover');
  const paths = roots.map(root => resolvedPath(expandUser(root)));
  const approved = new ApprovedRoots(paths, archive === undefined ? undefined : resolvedPath(expandUser(archive)));
  const files = listed(join(config.registry, 'galleries'));
  const entries = files.flatMap(file => {
    const dir = parsed(file)?.['dir'];
    if (typeof dir === 'string') return [{ file, dir }];
    report('unreadable', file, 'no gallery folder');
    return [];
  });
  let findings = auditRegistry(entries, approved);
  const totals = { manifests: 0, items: 0, unread: 0 };
  for (const dir of new Set([...entries.map(entry => realPath(entry.dir)), ...galleryFolders(paths).map(realPath)])) {
    const found = auditItems(join(dir, 'gallery.json'), dir, approved);
    if (!found) {
      totals.unread += 1;
      continue;
    }
    totals.manifests += 1;
    totals.items += found.items;
    findings += found.findings;
  }
  process.stdout.write(`checked ${files.length} registry entries, ${totals.manifests} manifests and ${totals.items} items: `
    + `${findings} findings; ${totals.unread} galleries have no readable manifest\n`);
}
