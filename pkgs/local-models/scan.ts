import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { looksLikeRepository } from './preflight.ts'
import type { Reference, Unresolved } from './preflight.ts'

export interface Finding {
  readonly reference: Reference
  readonly file: string
  readonly line: number
}

export interface ScanResult {
  readonly findings: readonly Finding[]
  readonly unresolved: readonly Unresolved[]
  readonly files: number
}

interface Call {
  readonly name: string
  readonly args: readonly Argument[]
  readonly index: number
}

interface Argument {
  readonly name?: string
  readonly value: string
}

const skippedDirectories = new Set([
  '.git', 'node_modules', '__pycache__', 'site-packages', 'dist-packages', '.venv', 'venv', '.tox', '.mypy_cache',
  '.pytest_cache', '.ruff_cache',
])
const maxFileBytes = 4 * 1024 * 1024
const maxCallLength = 6000
const lpipsBackbones: Readonly<Record<string, string>> = { alex: 'alexnet', vgg: 'vgg16', squeeze: 'squeezenet1_1' }
const modelishName = /repo|model|ckpt|checkpoint|pretrained|weights?|backbone|encoder|tokenizer/iu
const callPattern = new RegExp([
  String.raw`\b(from_pretrained|hf_hub_download|snapshot_download|load_state_dict_from_url|download_url_to_file)\s*\(`,
  String.raw`\b(torch\.hub\.load)\s*\(`,
  String.raw`\b(LearnedPerceptualImagePatchSimilarity)\s*\(`,
  String.raw`\b(lpips\.LPIPS)\s*\(`,
  String.raw`\b(?:torchvision\.)?models\.([a-z][a-z0-9_]*)\s*\(`,
  String.raw`(?<![\w.])(pipeline)\s*\(`,
].join('|'), 'gu')
const weightsPattern = /\b([A-Za-z]\w*?)_Weights\.([A-Z][A-Z0-9_]*)\b/gu
const assignmentPattern = /^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=[ \t]*[rRuU]?(['"])([^'"\\\n]+)\2[ \t]*(?:#.*)?$/gmu
const keywordPattern = /[(,][ \t\n]*([A-Za-z_]\w*)[ \t]*(?::[^=,()\n]+)?=[ \t]*[rRuU]?(['"])([^'"\\\n]+)\2/gu

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1)
  return starts
}

function lineOf(starts: readonly number[], index: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((starts[middle] ?? 0) <= index) low = middle
    else high = middle - 1
  }
  return low + 1
}

function definition(text: string, starts: readonly number[], index: number): boolean {
  return /^\s*def\s/u.test(text.slice(starts[lineOf(starts, index) - 1] ?? 0, index))
}

function blank(text: string): string {
  return text.replaceAll(/[^\n]/gu, ' ')
}

function stringEnd(text: string, index: number, quote: string): number {
  const triple = quote.length === 3
  let end = index + quote.length
  while (end < text.length && !text.startsWith(quote, end) && (triple || text[end] !== '\n')) {
    end += text[end] === '\\' ? 2 : 1
  }
  return Math.min(text.length, end + quote.length)
}

function quoteAt(text: string, index: number): string | undefined {
  const char = text[index]
  if (char !== '"' && char !== "'") return undefined
  return text.startsWith(char.repeat(3), index) ? char.repeat(3) : char
}

function code(text: string): string {
  let output = ''
  let index = 0
  while (index < text.length) {
    const quote = quoteAt(text, index)
    let stop = index + 1
    if (quote !== undefined) {
      stop = stringEnd(text, index, quote)
      output += quote.length === 3 ? blank(text.slice(index, stop)) : text.slice(index, stop)
    } else if (text[index] === '#') {
      const end = text.indexOf('\n', index)
      stop = end === -1 ? text.length : end
      output += blank(text.slice(index, stop))
    } else {
      output += text[index] ?? ''
    }
    index = stop
  }
  return output
}

function splitArgument(part: string): Argument {
  const keyword = /^([A-Za-z_]\w*)\s*=(?!=)([\s\S]*)$/u.exec(part)
  return keyword?.[1] !== undefined && keyword[2] !== undefined ? { name: keyword[1], value: keyword[2].trim() } : { value: part }
}

function callArguments(text: string, open: number): Argument[] | undefined {
  const parts: string[] = []
  let depth = 0
  let start = open + 1
  for (let index = open + 1; index < text.length && index - open < maxCallLength; index += 1) {
    const quote = quoteAt(text, index)
    const char = text[index]
    if (quote !== undefined) index = stringEnd(text, index, quote) - 1
    else if (char === '(' || char === '[' || char === '{') depth += 1
    else if ((char === ')' || char === ']' || char === '}') && depth > 0) depth -= 1
    else if (char === ')' || (char === ',' && depth === 0)) {
      parts.push(text.slice(start, index))
      start = index + 1
      if (char === ')') return parts.map((part) => part.trim()).filter(Boolean).map(splitArgument)
    }
  }
  return undefined
}

function literal(value: string): string | undefined {
  const match = /^[ru]?(['"])([^'"\\\n]*)\1$/iu.exec(value)
  return match?.[2]
}

function argument(args: readonly Argument[], position: number, ...names: string[]): Argument | undefined {
  return args.find((arg) => arg.name !== undefined && names.includes(arg.name)) ??
    args.filter((arg) => arg.name === undefined)[position]
}

class FileScan {
  readonly findings: Finding[] = []
  readonly unresolved: Unresolved[] = []
  readonly #constants = new Map<string, Set<string>>()
  readonly #starts: number[]
  readonly text: string
  readonly file: string
  readonly shown: string
  readonly roots: readonly string[]

  constructor(text: string, file: string, shown: string, roots: readonly string[]) {
    this.text = code(text)
    this.file = file
    this.shown = shown
    this.roots = roots
    this.#starts = lineStarts(text)
    for (const match of this.text.matchAll(assignmentPattern)) {
      const [, name, , value] = match
      if (name === undefined || value === undefined) continue
      this.#constants.set(name, (this.#constants.get(name) ?? new Set()).add(value))
    }
  }

  #line(index: number): number {
    return lineOf(this.#starts, index)
  }

  #add(reference: Reference, index: number): void {
    this.findings.push({ reference, file: this.shown, line: this.#line(index) })
  }

  #skip(call: Call, arg: Argument): void {
    const value = `${arg.name === undefined ? '' : `${arg.name}=`}${arg.value}`.replaceAll(/\s+/gu, ' ')
    const shown = `${call.name}(${value.length > 100 ? `${value.slice(0, 100)}…` : value}${call.args.length > 1 ? ', …' : ''})`
    this.unresolved.push({ file: this.shown, line: this.#line(call.index), call: shown })
  }

  #values(arg: Argument | undefined): string[] | undefined {
    if (arg === undefined) return undefined
    const value = literal(arg.value)
    if (value !== undefined) return [value]
    const constants = /^[A-Za-z_]\w*$/u.test(arg.value) ? this.#constants.get(arg.value) : undefined
    return constants === undefined ? undefined : [...constants]
  }

  #resolved(call: Call, arg: Argument | undefined): string[] {
    const values = this.#values(arg)
    if (values === undefined && arg !== undefined) this.#skip(call, arg)
    return values ?? []
  }

  #localPath(value: string): boolean {
    if (isAbsolute(value) || /^[.~$]/u.test(value)) return true
    return [dirname(this.file), ...this.roots].some((root) => existsSync(join(root, value)))
  }

  #optional(call: Call, arg: Argument | undefined): (string | undefined)[] | undefined {
    if (arg === undefined || arg.value === 'None') return [undefined]
    const values = this.#values(arg)
    if (values === undefined) this.#skip(call, arg)
    return values
  }

  #hub(call: Call, repositoryArg: Argument | undefined, files: { subfolder?: boolean; filename?: number } = {}): void {
    const revisions = this.#optional(call, argument(call.args, Infinity, 'revision'))
    const subfolders = files.subfolder === true ? this.#optional(call, argument(call.args, Infinity, 'subfolder')) : [undefined]
    const filenames = files.filename === undefined ? [undefined] : this.#optional(call, argument(call.args, files.filename, 'filename'))
    const repositories = this.#resolved(call, repositoryArg)
    if (revisions === undefined || subfolders === undefined || filenames === undefined) return
    const paths = subfolders.flatMap((subfolder) => filenames.map((filename) =>
      [subfolder, filename].filter((part) => part !== undefined && part !== '').join('/')))
    const wanted = repositories.filter((repository) => looksLikeRepository(repository) && !this.#localPath(repository))
    for (const [repository, revision, path] of wanted.flatMap((repository) =>
      revisions.flatMap((revision) => paths.map((path) => [repository, revision, path] as const)))) {
      this.#add({
        kind: 'hub',
        repository,
        ...(revision === undefined || revision === 'main' ? {} : { revision }),
        paths: path === '' ? [] : [path],
      }, call.index)
    }
  }

  #url(call: Call): void {
    const urls = this.#resolved(call, argument(call.args, 0, 'url')).filter((value) => /^https?:\/\//u.test(value))
    for (const url of urls) {
      const hub = /^https?:\/\/(?:huggingface\.co|hf\.co)\/(?!datasets\/|spaces\/)([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/u.exec(url)
      if (hub?.[1] !== undefined && hub[2] !== undefined && hub[3] !== undefined) {
        this.#add({ kind: 'hub', repository: hub[1], ...(hub[2] === 'main' ? {} : { revision: hub[2] }), paths: [hub[3]] }, call.index)
      } else {
        this.#add({ kind: 'url', url }, call.index)
      }
    }
  }

  #torchHub(call: Call): void {
    if (this.#values(argument(call.args, Infinity, 'source'))?.[0] === 'local') return
    const model = this.#values(argument(call.args, 1, 'model'))?.[0]
    for (const repository of this.#resolved(call, argument(call.args, 0, 'repo_or_dir'))) {
      if (!this.#localPath(repository)) this.#add({ kind: 'torch-hub', repository, ...(model === undefined ? {} : { model }) }, call.index)
    }
  }

  #lpips(call: Call): void {
    const netArg = call.name === 'lpips.LPIPS' ? argument(call.args, 1, 'net') : argument(call.args, 0, 'net_type')
    const nets = netArg === undefined ? ['alex'] : this.#resolved(call, netArg)
    for (const arch of nets.map((net) => lpipsBackbones[net])) {
      if (arch !== undefined) this.#add({ kind: 'torchvision', arch, tag: 'IMAGENET1K_V1' }, call.index)
    }
  }

  #torchvisionModel(call: Call): void {
    const weights = argument(call.args, Infinity, 'weights')
    const tag = weights === undefined ? undefined : literal(weights.value)
    if (argument(call.args, Infinity, 'pretrained')?.value === 'True') {
      this.#add({ kind: 'torchvision', arch: call.name, tag: 'IMAGENET1K_V1' }, call.index)
    } else if (tag !== undefined) {
      this.#add({ kind: 'torchvision', arch: call.name, tag: tag.toUpperCase() }, call.index)
    }
  }

  #call(call: Call): void {
    const { name, args } = call
    if (name === 'from_pretrained') this.#hub(call, argument(args, 0, 'pretrained_model_name_or_path', 'repo_id', 'model_id'), { subfolder: true })
    else if (name === 'hf_hub_download') this.#hub(call, argument(args, 0, 'repo_id'), { subfolder: true, filename: 1 })
    else if (name === 'snapshot_download') this.#hub(call, argument(args, 0, 'repo_id'))
    else if (name === 'load_state_dict_from_url' || name === 'download_url_to_file') this.#url(call)
    else if (name === 'torch.hub.load') this.#torchHub(call)
    else if (name === 'LearnedPerceptualImagePatchSimilarity' || name === 'lpips.LPIPS') this.#lpips(call)
    else if (name === 'pipeline') this.#hub(call, argument(args, 1, 'model'))
    else this.#torchvisionModel(call)
  }

  #calls(): void {
    for (const match of this.text.matchAll(callPattern)) {
      const name = match.slice(1).find(Boolean)
      if (name === undefined || definition(this.text, this.#starts, match.index)) continue
      const args = callArguments(this.text, match.index + match[0].length - 1)
      if (args !== undefined) this.#call({ name, args, index: match.index })
    }
  }

  #weights(): void {
    for (const match of this.text.matchAll(weightsPattern)) {
      const [, arch, tag] = match
      if (arch !== undefined && tag !== undefined) this.#add({ kind: 'torchvision', arch: arch.toLowerCase(), tag }, match.index)
    }
  }

  #namedRepositories(): void {
    const seen = new Set(this.findings.map((finding) => finding.line))
    for (const match of [...this.text.matchAll(assignmentPattern), ...this.text.matchAll(keywordPattern)]) {
      const [, name, , value] = match
      if (name === undefined || value === undefined || !modelishName.test(name)) continue
      if (!looksLikeRepository(value) || this.#localPath(value)) continue
      const index = match.index + match[0].indexOf(value)
      if (!seen.has(this.#line(index))) this.#add({ kind: 'hub', repository: value, paths: [] }, index)
    }
  }

  run(): void {
    this.#calls()
    this.#weights()
    this.#namedRepositories()
  }
}

async function* pythonFiles(path: string): AsyncGenerator<string> {
  const info = await stat(path)
  if (info.isFile()) {
    if (path.endsWith('.py')) yield path
    return
  }
  if (!info.isDirectory()) return
  const entries = await readdir(path, { withFileTypes: true })
  if (entries.some((entry) => entry.name === 'pyvenv.cfg')) return
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = join(path, entry.name)
    if (entry.isDirectory() && !skippedDirectories.has(entry.name)) yield* pythonFiles(child)
    else if (entry.isFile() && entry.name.endsWith('.py')) yield child
  }
}

function display(path: string, cwd: string): string {
  const shown = relative(cwd, path)
  return shown.startsWith('..') || isAbsolute(shown) ? path : shown
}

export async function scanPython(paths: readonly string[], cwd = process.cwd()): Promise<ScanResult> {
  const findings: Finding[] = []
  const unresolved: Unresolved[] = []
  let files = 0
  for (const root of paths.map((path) => resolve(cwd, path))) {
    for await (const file of pythonFiles(root)) {
      if ((await stat(file)).size > maxFileBytes) continue
      files += 1
      const scan = new FileScan(await readFile(file, 'utf8'), file, display(file, cwd), [root, cwd])
      scan.run()
      findings.push(...scan.findings)
      unresolved.push(...scan.unresolved)
    }
  }
  return { findings, unresolved, files }
}
