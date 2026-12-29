import { randomBytes } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { access, copyFile, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { altText, captionLines, generationText, headline, nearbySteps, slideRuns } from './carousel.js';
import { parseSpec } from './commands.ts';
import type { BatchEntry } from './commands.ts';
import { config, GalleryError } from './config.ts';
import type { Generation } from './generation.ts';
import { escapeHtml } from './http.ts';
import { isSystemError } from './manifest.ts';
import type { MediaInfo, Status } from './manifest.ts';
import { convertFrame } from './media.ts';

const MiB = 1024 * 1024;
// Orca shows a placeholder past 32 images, 8 MiB for one or 16 MiB together, refuses a page over 512 KiB,
// and shows at most 8 pages in one reply.
const limits = { images: 32, imageBytes: 8 * MiB, pageImageBytes: 16 * MiB, htmlBytes: 500 * 1024, pages: 8 };
const keepBytes = 512 * 1024;
const displayEdge = 1920;
const encoders = 4;
const shownTypes = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.svg']);
const groupLabels: Record<Status, string> = { review: 'Needs review', new: 'New', done: 'Done' };
const groupOrder: readonly Status[] = ['review', 'new', 'done'];

interface Slide {
  id: string;
  path: string;
  name: string;
  status: Status;
  section: string;
  caption: string;
  note: string;
  ask: string;
  generation: Generation | undefined;
}

interface Copy {
  file: string;
  bytes: number;
  resized: boolean;
}

interface Run {
  group: string;
  label: string;
  items: Slide[];
}

interface Deck {
  title: string;
  copies: ReadonlyMap<string, Copy>;
  sectionNotes: ReadonlyMap<string, string>;
}

function hasSize({ width = 0, height = 0 }: MediaInfo): boolean {
  return width > 0 && height > 0;
}

function numbered(entries: readonly BatchEntry[], first: number): Slide[] {
  const taken = new Set<string>();
  for (const { id } of entries) {
    if (id === undefined) continue;
    if (taken.has(id)) throw new GalleryError(`#${id} is used twice`);
    taken.add(id);
  }
  let next = first;
  return entries.map(({ media, options, id: given }, index) => {
    if (media.kind !== 'image') {
      throw new GalleryError(`item ${index + 1} is a video, which a chat page can't play; publish the batch with "media-gallery batch" and "media-gallery serve"`);
    }
    // A chat page would show a file that ffprobe can't read as a broken image. It gives no size for an SVG either.
    if (extname(media.path).toLowerCase() !== '.svg' && !hasSize(media.info)) {
      throw new GalleryError(`item ${index + 1} is not an image that can be read: ${media.path}`);
    }
    while (given === undefined && taken.has(String(next))) next += 1;
    const id = given ?? String(next++);
    return { ...options, id, path: media.path, name: basename(media.path) };
  });
}

async function chatFolder(): Promise<string> {
  const folder = config.chatScratch;
  if (folder === undefined) throw new GalleryError('ORCA_CHAT_SCRATCH_DIR is not set, so there is no Orca chat to show pages in; use "media-gallery serve"');
  try {
    await access(folder, constants.W_OK);
  } catch (error) {
    throw new GalleryError(`can't write to ORCA_CHAT_SCRATCH_DIR (${folder}); use "media-gallery serve"`, { cause: error });
  }
  return folder;
}

async function isAnimated(path: string, type: string): Promise<boolean> {
  if (type === '.gif') return true;
  if (type !== '.png' && type !== '.webp') return false;
  const handle = await open(path);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65_536), 0, 65_536, 0);
    const head = buffer.subarray(0, bytesRead);
    if (type === '.png') return head.includes('acTL');
    return head.subarray(12, 16).toString('latin1') === 'VP8X' && ((head[20] ?? 0) & 0x02) !== 0;
  } finally {
    await handle.close();
  }
}

async function displayCopy(source: string, target: string): Promise<void> {
  const original = await open(source);
  try {
    await convertFrame(original, {
      input: ['-n'],
      output: ['-vf', `scale='min(${displayEdge},iw)':'min(${displayEdge},ih)':force_original_aspect_ratio=decrease`,
        '-c:v', 'libwebp', '-quality', '88', `file:${target}`],
    });
  } catch (error) {
    throw new GalleryError(`could not make a display copy of ${source}`, { cause: error });
  } finally {
    await original.close();
  }
}

async function copyImage(slide: Slide, folder: string, stem: string): Promise<Copy> {
  const type = extname(slide.path).toLowerCase();
  const { size } = await stat(slide.path);
  const unchanged = type === '.svg' || await isAnimated(slide.path, type);
  if (unchanged && size > limits.imageBytes) {
    throw new GalleryError(`#${slide.id} ${slide.name} is an SVG or animation over 8 MB, which Orca won't show; make a smaller copy or use "media-gallery serve"`);
  }
  if (unchanged || (shownTypes.has(type) && size <= keepBytes)) {
    const file = `${stem}${type}`;
    await copyFile(slide.path, join(folder, file), constants.COPYFILE_EXCL);
    return { file, bytes: size, resized: false };
  }
  const file = `${stem}.webp`;
  await displayCopy(slide.path, join(folder, file));
  const { size: bytes } = await stat(join(folder, file));
  if (bytes > limits.imageBytes) throw new GalleryError(`#${slide.id} ${slide.name} is still over 8 MB as a display copy; make a smaller one`);
  return { file, bytes, resized: true };
}

async function copyImages(slides: readonly Slide[], folder: string, prefix: string): Promise<Map<string, Copy>> {
  const copies = new Map<string, Copy>();
  const width = Math.max(2, ...slides.map(({ id }) => id.length));
  const waiting = [...slides];
  async function work(): Promise<void> {
    for (let slide = waiting.shift(); slide; slide = waiting.shift()) {
      copies.set(slide.id, await copyImage(slide, folder, `${prefix}-${slide.id.padStart(width, '0')}`));
    }
  }
  const results = await Promise.allSettled(Array.from({ length: encoders }, work));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  return copies;
}

function link(target: Slide | undefined, label: string, arrow: string): string {
  return target ? `<a class="arrow" aria-label="${label}" href="#c${target.id}">${arrow}</a>` : '';
}

function slideHtml(slide: Slide, { run, panel, deck }: { run: Run; panel: readonly Slide[]; deck: Deck }): string {
  const position = panel.indexOf(slide);
  const several = panel.length > 1;
  const title = headline(slide);
  const steps = nearbySteps(run.items, slide)
    .map(id => `<a href="#c${id}" aria-label="Image ${id}" class="${id === slide.id ? 'current' : ''}">${id}</a>`).join('');
  const lines = captionLines(slide).map(({ label, text }) =>
    `<p>${[label ? `<b>${escapeHtml(label)}</b>` : '', escapeHtml(text)].filter(Boolean).join(' · ')}</p>`);
  const sectionNote = slide.status === 'done' ? deck.sectionNotes.get(slide.section) ?? '' : '';
  if (sectionNote) lines.push(`<p>${escapeHtml(sectionNote)}</p>`);
  const more = [slide.generation ? generationText(slide.generation) : '', `Original · ${slide.path}`].filter(Boolean).join('\n\n');
  return `<article id="c${slide.id}" aria-label="${escapeHtml(title)}">`
    + `<header><span class="course">${escapeHtml(run.label)}</span><span class="counter">${position + 1} / ${panel.length}</span><div class="steps">${steps}</div></header>`
    + `<input class="zoom" id="z${slide.id}" type="checkbox" aria-label="Zoom ${escapeHtml(title)}">`
    + `<figure><label for="z${slide.id}"><img src="${deck.copies.get(slide.id)?.file ?? ''}" alt="${escapeHtml(altText(slide))}"></label>`
    + `<figcaption><div class="line">${several ? link(panel.at(position - 1), 'Previous image', '←') : ''}`
    + `<h2><span class="id">#${slide.id}</span> ${escapeHtml(title)}</h2>`
    + `${several ? link(panel[(position + 1) % panel.length], 'Next image', '→') : ''}</div>${lines.join('')}</figcaption></figure>`
    + `<details><summary>${slide.generation ? 'Generation' : 'Original'}</summary><div class="more">${escapeHtml(more)}</div></details></article>`;
}

const styles = readFileSync(join(import.meta.dirname, 'carousel.css'), 'utf8');

function pageHtml(title: string, runs: readonly Run[], deck: Deck): string {
  const panel = runs.flatMap(run => run.items);
  const slides = runs.flatMap(run => run.items.map(slide => slideHtml(slide, { run, panel, deck })));
  const jumps = runs.map(run => `<a href="#c${run.items[0]?.id ?? ''}">${escapeHtml(run.label)}</a>`);
  const nav = runs.length > 1 ? `<nav aria-label="Jump to section">${jumps.join('')}</nav>` : '';
  const hints = [panel.length > 1 ? 'Swipe or use ← →' : '', 'Tap art to zoom',
    panel.some(slide => deck.copies.get(slide.id)?.resized === true) ? 'WebP previews' : ''].filter(Boolean).join(' · ');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<title>${escapeHtml(title)}</title>\n<style>\nbody { margin: 0; background: var(--background, #fff); }\n${styles}</style></head><body><main class="carousel">`
    + `<div role="region" aria-label="${escapeHtml(deck.title)}" aria-roledescription="carousel" tabindex="0" class="deck">${slides.join('')}</div>`
    + `${nav}<footer>${hints}</footer></main></body></html>\n`;
}

function divide(runs: readonly Run[], { count, keepRuns }: { count: number; keepRuns: boolean }): Run[][] {
  const slides = runs.flatMap(run => run.items.map(slide => ({ run, slide })));
  const starts = slides.flatMap(({ run }, index) => index > 0 && run !== slides[index - 1]?.run ? [index] : []);
  const cuts = [0];
  for (let panel = 1; panel < count; panel++) {
    const previous = cuts.at(-1) ?? 0;
    const ideal = Math.max(previous + 1, Math.round(slides.length * panel / count));
    const [nearest] = keepRuns
      ? starts.filter(start => start > previous && Math.abs(start - ideal) <= slides.length / count / 3)
        .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))
      : [];
    cuts.push(nearest ?? ideal);
  }
  return cuts.map((cut, index) => {
    const kept = new Set(slides.slice(cut, cuts[index + 1]).map(({ slide }) => slide));
    return runs.map(run => ({ ...run, items: run.items.filter(slide => kept.has(slide)) })).filter(run => run.items.length);
  }).filter(panel => panel.length);
}

function fits(runs: readonly Run[], deck: Deck): boolean {
  const panel = runs.flatMap(run => run.items);
  const bytes = panel.reduce((total, slide) => total + (deck.copies.get(slide.id)?.bytes ?? 0), 0);
  return panel.length <= limits.images && bytes <= limits.pageImageBytes
    && Buffer.byteLength(pageHtml(panelTitle(deck.title, panel, limits.pages), runs, deck)) <= limits.htmlBytes;
}

function panels(runs: readonly Run[], deck: Deck): Run[][] {
  const total = runs.reduce((count, run) => count + run.items.length, 0);
  for (let count = Math.ceil(total / limits.images); count <= Math.min(limits.pages, total); count++) {
    for (const keepRuns of [true, false]) {
      const divided = divide(runs, { count, keepRuns });
      if (divided.every(panel => fits(panel, deck))) return divided;
    }
  }
  throw new GalleryError(`${total} images don't fit the ${limits.pages} pages one reply can show; split the batch over several replies, or use "media-gallery serve"`);
}

function panelTitle(title: string, panel: readonly Slide[], pages: number): string {
  const first = Number(panel[0]?.id);
  const last = first + panel.length - 1;
  if (pages === 1) return title;
  if (panel.length === 1) return `${title} · #${first}`;
  const contiguous = panel.every(({ id }, index) => Number(id) === first + index);
  return contiguous ? `${title} · ${first}–${last}` : `${title} · from #${first}`;
}

function directive(file: string, title: string): string {
  const plain = title.replaceAll(/["\\{}\p{Cc}]+/gu, ' ').trim().slice(0, 120);
  return `::orca-visual{file="${file}" title="${plain}"}`;
}

async function discard(folder: string, prefix: string): Promise<void> {
  for (const name of await readdir(folder)) if (name.startsWith(`${prefix}-`)) await rm(join(folder, name), { force: true });
}

export async function inline(file: string | undefined, first: number): Promise<void> {
  const fromStdin = file === undefined || file === '' || file === '-';
  const spec = parseSpec(fromStdin ? await text(process.stdin) : await readFile(file, 'utf8'), { ids: 'allow' });
  const slides = numbered(spec.entries, first);
  const folder = await chatFolder();
  const title = spec.title.trim() || 'Gallery';
  const slug = title.normalize('NFKD').toLowerCase().replaceAll(/[^a-z0-9]+/gu, '-').replaceAll(/^-+|-+$/gu, '').slice(0, 40) || 'gallery';
  const prefix = `${slug}-${randomBytes(3).toString('hex')}`;
  const groups = groupOrder.map(status => ({ key: status, label: groupLabels[status], items: slides.filter(slide => slide.status === status) }))
    .filter(group => group.items.length);
  const runs = slideRuns(groups, spec.sections.map(([name]) => name));
  try {
    const copies = await copyImages(slides, folder, prefix);
    const deck = { title, copies, sectionNotes: new Map(spec.sections) };
    const pages = panels(runs, deck);
    const output = [];
    for (const [index, page] of pages.entries()) {
      const panel = page.flatMap(run => run.items);
      const name = `${prefix}-p${index + 1}.html`;
      const heading = panelTitle(title, panel, pages.length);
      await writeFile(join(folder, name), pageHtml(heading, page, deck), { flag: 'wx' });
      output.push(directive(name, heading), ...panel.map(slide => `  #${slide.id} ${headline(slide)}  ${slide.path}`));
    }
    const resized = [...copies.values()].filter(copy => copy.resized).length;
    output.push(`${slides.length} images on ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}; ${resized} shown as display-sized WebP copies, originals unchanged`);
    process.stdout.write(`${output.join('\n')}\n`);
  } catch (error) {
    await discard(folder, prefix);
    if (error instanceof Error && isSystemError(error)) throw new GalleryError(`could not write the pages: ${error.message}`, { cause: error });
    throw error;
  }
}
