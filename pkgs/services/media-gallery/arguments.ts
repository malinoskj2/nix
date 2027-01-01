import { helpText, usage } from './help.ts';
import type { HelpPage } from './help.ts';
import { statuses } from './manifest.ts';
import type { Status } from './manifest.ts';

const commands = ['init', 'batch', 'inline', 'add', 'mark', 'edit', 'remove', 'section', 'list', 'serve', 'url', 'stop', 'hub',
  'review-submit', 'review-result', 'review-access', '_run', 'review-ticket', 'review-notify', 'link', 'feedback-result',
  'feedback-notify', 'audit', '_orca'] as const;
type Command = typeof commands[number];
const shown = commands.filter(command => !command.startsWith('_'));
type Scope = 'main' | Command;
type Option = 'caption' | 'note' | 'ask' | 'section' | Status | 'dir' | 'title' | 'section-note' | 'all' | 'local' | 'port' | 'bind' | 'url' | 'discover'
  | 'generation' | 'model' | 'prompt' | 'seed' | 'gallery' | 'archive' | 'first';

interface OptionSpec {
  name: Option;
  kind: 'flag' | 'value' | 'group';
  text?: string;
  required?: boolean;
}

interface Spec {
  options?: readonly OptionSpec[];
  positional?: { name: string; min: number; max: number; text?: string };
  summary?: string;
  description?: string;
}

const value = (name: Option, text?: string): OptionSpec => ({ name, kind: 'value', ...(text === undefined ? {} : { text }) });
const flag = (name: Option, text?: string): OptionSpec => ({ name, kind: 'flag', ...(text === undefined ? {} : { text }) });
const group = (name: Option, text?: string): OptionSpec => ({ ...flag(name, text), kind: 'group' });
const generationOptions = [
  value('generation', 'generation metadata as a JSON object or a JSON file: model, prompt, negative_prompt, seed, width, height, duration, parameters'),
  value('model', 'model name (not a path)'), value('prompt', 'generation prompt'), value('seed', 'exact seed'),
];

const specs: Record<Scope, Spec> = {
  main: {
    options: [value('dir', 'gallery directory (default: <repo>/.tmp/gallery)')],
    description: 'Build and serve a live, mobile-friendly gallery of images and videos for review.',
  },
  init: { options: [value('title')], summary: 'start a fresh gallery, dropping all items' },
  batch: {
    summary: 'start a new batch from a JSON spec, marking earlier review and new items done',
    description: 'Spec: {"title": str, "keep": bool, "sections": {name: note}, "items": [{"path", "status" (review|new|done), "section", "caption", "note", "ask", "generation"}]}. Paths are relative to the working directory.',
    positional: { name: 'file', min: 0, max: 1, text: 'spec file (default: stdin)' },
  },
  inline: {
    summary: 'write image carousel pages for an Orca chat',
    description: 'Takes the same spec as batch, for images only, where an item may also have an "id" to keep its number. Writes the pages and copies of the images to ORCA_CHAT_SCRATCH_DIR, and prints the lines that show them in a reply.',
    options: [value('first', 'number for the first item without an id (default: 1)')],
    positional: { name: 'file', min: 0, max: 1, text: 'spec file (default: stdin)' },
  },
  add: {
    summary: 'add files to the current batch, or refresh ones already in the gallery',
    options: [value('section', "group heading (default: the item's current one, else Media)"),
      value('section-note', 'text shown under the section heading'), group('review', 'pin under Needs review'),
      group('done', 'plain item'), value('caption'), value('note', 'longer context shown in the viewer'),
      value('ask', 'question or request for the human, shown under the item'), value('title', 'gallery title'),
      ...generationOptions],
    positional: { name: 'files', min: 1, max: Infinity },
  },
  mark: { options: [flag('all'), ...statuses.map(status => group(status))], positional: { name: 'ids', min: 0, max: Infinity },
    summary: "change items' status" },
  edit: { options: [value('caption'), value('note'), value('ask'), value('section'), ...generationOptions],
    positional: { name: 'id', min: 1, max: 1 }, summary: "change an item's caption, note, section or generation details" },
  remove: { positional: { name: 'ids', min: 1, max: Infinity }, summary: 'drop items from the gallery (files stay)' },
  section: { options: [value('note')], positional: { name: 'name', min: 1, max: 1 }, summary: 'create a section or set its note' },
  list: { summary: 'print every item' },
  serve: { options: [flag('local', 'run a server for this session instead of the hub'), value('port', 'port for a local server')],
    summary: "publish on the host's gallery hub (or a local server) and print the URL" },
  url: { summary: "print the gallery's URL" },
  stop: { summary: 'unpublish the gallery and stop any local server' },
  hub: { options: [value('port'), value('bind'), value('url', 'public base URL (default: http://<LAN address>:<port>)'),
    value('discover', 'serve only galleries under these roots, and register the ones found there'),
    value('archive', 'where projects keep archived files, as <day>/<original path>')], summary: 'serve every registered gallery (the long-running host service)' },
  'review-submit': { positional: { name: 'file', min: 0, max: 1, text: 'JSON submission (default: stdin)' },
    summary: 'publish a durable review round and print its receipt' },
  'review-result': { positional: { name: 'receipt', min: 1, max: 1 }, summary: 'read the decision for a review round' },
  'review-access': { summary: 'print the reviewer access link on the host' },
  'review-ticket': { positional: { name: 'repo/change dispatch', min: 2, max: 2 }, summary: 'issue a scoped publisher ticket on the host',
    options: [value('gallery', 'gallery directory this dispatch may link for feedback')] },
  'review-notify': { positional: { name: 'receipt', min: 1, max: 1 }, summary: 'resume decision notifications in the submitting Orca dispatch' },
  link: { summary: "link the gallery to this dispatch's publisher ticket so the human can send feedback to you" },
  'feedback-result': { positional: { name: 'feedback', min: 1, max: 1 }, summary: 'read feedback sent from a linked gallery' },
  'feedback-notify': { summary: 'resume gallery feedback notifications in the linked Orca dispatch' },
  audit: { options: [value('discover', "the hub's roots"), value('archive', "the hub's archive")],
    summary: 'list registered galleries and items that point outside the given roots, without changing or serving anything' },
  _orca: {},
  _run: { options: [{ ...value('port'), required: true }] },
};

function optionLabel(option: OptionSpec): string {
  if (option.kind !== 'value') return `--${option.name}`;
  if (option.name === 'discover') return '--discover [DISCOVER ...]';
  return `--${option.name} ${option.name.toUpperCase().replaceAll('-', '_')}`;
}

function optionUsage(scope: Scope, options: readonly OptionSpec[]): string[] {
  const parts = ['[-h]'];
  const groupOptions = options.filter(option => option.kind === 'group');
  for (const option of options) {
    const label = optionLabel(option);
    if (option.kind !== 'group') parts.push(option.required === true ? label : `[${label}]`);
    else if (option === groupOptions[0]) {
      const groupParts = groupOptions.map(optionLabel).join(' | ').split(/ (?=--)/u);
      const first = scope === 'mark' ? '(' : '[';
      const last = scope === 'mark' ? ')' : ']';
      parts.push(...groupParts.map((part, index) =>
        `${index === 0 ? first : ''}${part}${index === groupParts.length - 1 ? last : ''}`));
    }
  }
  return parts;
}

function positionalHelp(scope: Scope): HelpPage['positionals'] {
  if (scope === 'main') {
    const label = `{${shown.join(',')}}`;
    const rows = shown.flatMap(command => {
      const text = specs[command].summary;
      return text === undefined ? [] : [{ label: command, text, nested: true }];
    });
    return { usage: `${label} ...`, rows: [{ label }, ...rows] };
  }
  const slot = specs[scope].positional;
  if (!slot) return undefined;
  const { name, text, min, max } = slot;
  const repeated = max === Infinity ? `${name} ...` : name;
  const formatted = min === 0 ? `[${repeated}]` : max === Infinity ? `${name} [${repeated}]` : name;
  return { usage: formatted, rows: [{ label: name, ...(text === undefined ? {} : { text }) }] };
}

function page(scope: Scope): HelpPage {
  const { options = [], description } = specs[scope];
  const positionals = positionalHelp(scope);
  return {
    program: scope === 'main' ? 'media-gallery' : `media-gallery ${scope}`,
    options: {
      usage: optionUsage(scope, options),
      rows: [{ label: '-h, --help', text: 'show this help message and exit' },
        ...options.map(option => ({ label: optionLabel(option), ...(option.text === undefined ? {} : { text: option.text }) }))],
    },
    ...(description === undefined ? {} : { description }),
    ...(positionals === undefined ? {} : { positionals }),
  };
}

export interface Parsed {
  command: Command;
  directory: string | undefined;
  values: Partial<Record<Option, string>>;
  flags: Set<Option>;
  positionals: string[];
  discover: string[];
  status: Status;
  port: number | undefined;
}

interface Collected extends Omit<Parsed, 'command' | 'directory' | 'status'> {
  status?: Status;
  extra: string[];
}

export class UsageError extends Error {
  override readonly name = 'UsageError';

  constructor(scope: Scope, message: string) {
    const descriptor = page(scope);
    super(`${usage(descriptor)}\n${descriptor.program}: error: ${message}`);
  }
}

class Help extends Error {
  override readonly name = 'Help';
}

function repr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('\t', '\\t').replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n').replaceAll(quote, `\\${quote}`);
  return quote + escaped + quote;
}

function looksLikeOption(token: string): boolean {
  return token.startsWith('-') && token !== '-' && !/^-(?:\p{Nd}+|\p{Nd}*\.\p{Nd}+)$/u.test(token);
}

function optionName(scope: Scope, token: string): Option | 'help' | undefined {
  if (token.startsWith('-h')) return 'help';
  if (!token.startsWith('--')) return undefined;
  const name = token.slice(2);
  const options = ['help' as const, ...(specs[scope].options ?? []).map(option => option.name)];
  const exact = options.find(option => option === name);
  if (exact) return exact;
  const matches = options.filter(option => option.startsWith(name));
  if (matches.length > 1) {
    throw new UsageError(scope, `ambiguous option: ${token} could match ${matches.map(option => `--${option}`).join(', ')}`);
  }
  return matches[0];
}

function takeValues(tokens: string[]): string[] {
  const count = tokens.findIndex(looksLikeOption);
  return tokens.splice(0, count === -1 ? tokens.length : count);
}

function recordFlag(scope: Scope, parsed: Collected, option: Option | 'help', argument: string | undefined): void {
  if (argument !== undefined) {
    const name = option === 'help' ? '-h/--help' : `--${option}`;
    throw new UsageError(scope, `argument ${name}: ignored explicit argument ${repr(argument)}`);
  }
  if (option === 'help') throw new Help(helpText(page(scope)));
  const status = statuses.find(value => value === option);
  if (status && parsed.status && parsed.status !== status) {
    throw new UsageError(scope, `argument --${status}: not allowed with argument --${parsed.status}`);
  }
  if (status) parsed.status = status;
  parsed.flags.add(option);
}

function readOption(scope: Scope, parsed: Collected, tokens: string[], token: string): void {
  const equals = token.indexOf('=');
  const key = equals < 0 ? token : token.slice(0, equals);
  const explicit = equals < 0 ? undefined : token.slice(equals + 1);
  const option = optionName(scope, key);
  if (!option) {
    parsed.extra.push(token);
    return;
  }
  if (option === 'help' || specs[scope].options?.some(spec => spec.name === option && spec.kind !== 'value')) {
    const argument = explicit ?? (key.startsWith('-h') && key !== '-h' ? key.slice(2) : undefined);
    recordFlag(scope, parsed, option, argument);
    return;
  }
  if (option === 'discover') {
    parsed.discover = explicit === undefined ? takeValues(tokens) : [explicit];
    return;
  }
  const value = explicit ?? (tokens[0] !== undefined && !looksLikeOption(tokens[0]) ? tokens.shift() : undefined);
  if (value === undefined) throw new UsageError(scope, `argument --${option}: expected one argument`);
  if (option === 'port') parsed.port = integerPort(scope, value);
  parsed.values[option] = value;
}

function integerPort(scope: Scope, value: string): number {
  if (!/^[+-]?\p{Nd}(?:_?\p{Nd})*$/u.test(value.trim())) {
    throw new UsageError(scope, `argument --port: invalid int value: ${repr(value)}`);
  }
  return Number(value.trim().replaceAll('_', '').replaceAll(/\p{Nd}/gu, digit => {
    const code = digit.codePointAt(0) ?? 0;
    let start = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    return String((code - start) % 10);
  }));
}

function takePositionals(tokens: string[], separator: 'strip' | 'keep'): string[] {
  const group = takeValues(tokens);
  if (tokens[0] === '--') {
    if (separator === 'strip') tokens.shift();
    group.push(...tokens.splice(0));
  }
  return group;
}

function validate(scope: Scope, parsed: Collected): void {
  const positional = specs[scope].positional;
  if (positional && parsed.positionals.length < positional.min) {
    throw new UsageError(scope, `the following arguments are required: ${positional.name}`);
  }
  if (scope === 'mark' && !parsed.status) throw new UsageError(scope, 'one of the arguments --review --new --done is required');
  if (parsed.values.first !== undefined && !/^[1-9]\d{0,5}$/u.test(parsed.values.first)) {
    throw new UsageError(scope, `argument --first: expected a positive number: ${repr(parsed.values.first)}`);
  }
  if (scope === '_run' && parsed.port === undefined) throw new UsageError(scope, 'the following arguments are required: --port');
}

function collect(scope: Scope, tokens: string[]): Collected {
  const spec = specs[scope];
  const parsed: Collected = { extra: [], positionals: [], values: {}, flags: new Set(), discover: [], port: undefined };
  let positionalFinished = false;
  while (tokens[0] !== undefined) {
    const token = tokens[0];
    if (token !== '--' && looksLikeOption(token)) {
      tokens.shift();
      readOption(scope, parsed, tokens, token);
      continue;
    }
    if (scope === 'main') break;
    const available = positionalFinished ? undefined : spec.positional;
    const group = takePositionals(tokens, available ? 'strip' : 'keep');
    if (!available) parsed.extra.push(...group);
    else {
      parsed.positionals.push(...group.slice(0, available.max));
      parsed.extra.push(...group.slice(available.max));
      positionalFinished = group.length > 0;
    }
  }
  validate(scope, parsed);
  return parsed;
}

export function parseArguments(args: string[]): { kind: 'help'; text: string } | { kind: 'command'; args: Parsed } {
  try {
    const tokens = [...args];
    const root = collect('main', tokens);
    if (tokens[0] === '--') tokens.shift();
    const name = tokens.shift();
    if (name === undefined) throw new UsageError('main', 'the following arguments are required: command');
    const command = commands.find(value => value === name);
    if (!command) throw new UsageError('main', `argument command: invalid choice: ${repr(name)} (choose from ${shown.map(repr).join(', ')})`);
    const { extra, ...parsed } = collect(command, tokens);
    const unrecognized = [...root.extra, ...extra];
    if (unrecognized.length) throw new UsageError('main', `unrecognized arguments: ${unrecognized.join(' ')}`);
    if (command === 'mark' && !parsed.positionals.length && !parsed.flags.has('all')) {
      throw new UsageError('main', 'mark needs item ids or --all');
    }
    return { kind: 'command', args: { command, directory: root.values.dir, ...parsed, status: parsed.status ?? 'new' } };
  } catch (error) {
    if (error instanceof Help) return { kind: 'help', text: error.message };
    throw error;
  }
}
