import { config } from './config.ts';

interface Row {
  label: string;
  text?: string;
  nested?: boolean;
}

export interface HelpPage {
  program: string;
  description?: string;
  options: { usage: readonly string[]; rows: readonly Row[] };
  positionals?: { usage: string; rows: readonly Row[] };
}

function wrapParts(parts: readonly string[], width: number, firstColumn: number, column: number): string[] {
  const lines: string[] = [];
  let line = '';
  let indent = firstColumn;
  for (const part of parts) {
    if (line !== '' && indent + line.length + 1 + part.length > width) {
      lines.push(line);
      line = '';
      indent = column;
    }
    line = line === '' ? part : `${line} ${part}`;
  }
  if (line !== '') lines.push(line);
  return lines;
}

export function usage(page: HelpPage): string {
  const prefix = 'usage: ';
  const width = config.columns - 2;
  const options = page.options.usage;
  const positionals = page.positionals ? [page.positionals.usage] : [];
  const full = [page.program, ...options, ...positionals].join(' ');
  if (prefix.length + full.length <= width) return prefix + full;

  const followsProgram = prefix.length + page.program.length <= 0.75 * width;
  const column = followsProgram ? prefix.length + page.program.length + 1 : prefix.length;
  const separate = wrapParts([...options, ...positionals], width, column, column);
  const isSplit = separate.length > 1;
  const lines = followsProgram
    ? [...wrapParts([page.program, ...options], width, prefix.length, column), ...wrapParts(positionals, width, column, column)]
    : [page.program, ...(isSplit ? [...wrapParts(options, width, column, column), ...wrapParts(positionals, width, column, column)] : separate)];
  return prefix + lines.join(`\n${' '.repeat(column)}`);
}

function wrap(text: string, width: number): string[] {
  const tokens = text.match(/\S+| +/gu)?.flatMap(token => token.split(/(?<=\p{L}-)(?=\p{L})/u)) ?? [];
  const lines: string[] = [];
  let line = '';
  for (let token of tokens) {
    if (line === '' && token.trim() === '') continue;
    if (line.length + token.length <= width) {
      line += token;
      continue;
    }
    if (token.length > width) {
      while (line.length + token.length > width) {
        const available = width - line.length;
        lines.push((line + token.slice(0, available)).trimEnd());
        token = token.slice(available);
        line = '';
      }
    } else {
      lines.push(line.trimEnd());
      line = '';
    }
    if (token.trim() !== '') line += token;
  }
  if (line.trim() !== '') lines.push(line.trimEnd());
  return lines;
}

function helpRow(row: Row, column: number, width: number): string {
  const label = (row.nested ? '    ' : '  ') + row.label;
  if (row.text === undefined) return label;
  const indent = ' '.repeat(column);
  const start = label.length <= column - 2 ? label.padEnd(column, ' ') : `${label}\n${indent}`;
  return start + wrap(row.text, Math.max(width - column, 11)).join(`\n${indent}`);
}

export function helpText(page: HelpPage): string {
  const width = config.columns - 2;
  const sections = [usage(page)];
  if (page.description !== undefined) sections.push(wrap(page.description, Math.max(11, width)).join('\n'));
  const positionals = page.positionals?.rows ?? [];
  const longest = Math.max(...[...positionals, ...page.options.rows].map(row => row.label.length + (row.nested ? 4 : 2)));
  const column = Math.min(longest + 2, 24, Math.max(width - 20, 4));
  if (positionals.length) sections.push(['positional arguments:', ...positionals.map(row => helpRow(row, column, width))].join('\n'));
  sections.push(['options:', ...page.options.rows.map(row => helpRow(row, column, width))].join('\n'));
  return `${sections.join('\n\n')}\n`;
}
