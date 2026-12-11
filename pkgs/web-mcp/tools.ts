import { array, number, object, string } from './json.ts'
import type { Endpoints } from './paths.ts'

export const instructions = [
  'Live web access from this machine: `search` finds pages, `scrape` reads one.',
  'Use them whenever an answer depends on current or recent information (news, releases, prices, versions, events after your training data),',
  'on facts you are not certain of, or on the contents of a specific URL. Search first, then scrape the most relevant results',
  'and cite the URLs you read. Do not answer from memory when the user asks about something current.',
].join(' ')

export const tools = [
  {
    name: 'search',
    description: 'Search the web and get result titles, URLs and snippets. Use it on your own whenever a question '
      + 'involves current or recent information (news, latest versions or releases, prices, schedules, anything after your '
      + 'training data), facts you are unsure of, or when the user asks you to look something up. Snippets are short: '
      + 'call `scrape` on the best URLs to read the pages before answering, and cite them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms, as you would type them into a search engine.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Results to return (default 8).' },
        time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only results from this recent period.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'scrape',
    description: 'Fetch one web page, PDF or document by URL and return its main content as markdown. Use it to read '
      + 'search results or any URL the user gives before answering from them, and cite the URL. Pages that need '
      + 'JavaScript are rendered in a headless browser. Long pages come back in parts: pass `start` to read further.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http or https URL to read.' },
        start: { type: 'integer', minimum: 0, description: 'Character offset to continue a long page from (default 0).' },
        max_characters: { type: 'integer', minimum: 1000, maximum: 100000, description: 'Characters to return (default 12000).' },
        full_page: { type: 'boolean', description: 'Keep navigation, headers and footers instead of only the main content.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
] as const

export class ToolError extends Error {}

type Arguments = Record<string, unknown>

function text(args: Arguments, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || value.trim() === '') throw new ToolError(`\`${name}\` must be a non-empty string`)
  return value.trim()
}

function integer(args: Arguments, name: string, bounds: { fallback: number; min: number; max: number }): number {
  const { fallback, min, max } = bounds
  const value = args[name]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(`\`${name}\` must be an integer from ${String(min)} to ${String(max)}`)
  }
  return value
}

interface SearchResult {
  url: string
  title: string | undefined
  content: string
  engines: string[]
  published: string | undefined
}

function searchResult(value: unknown): SearchResult | undefined {
  const result = object(value)
  const url = string(result['url'])
  if (!url) return undefined
  return {
    url,
    title: string(result['title'])?.trim(),
    content: string(result['content']) ?? '',
    engines: array(result['engines']).map(string).filter(engine => engine !== undefined),
    published: string(result['publishedDate'])?.slice(0, 10),
  }
}

export async function search(services: () => Promise<Endpoints>, args: Arguments): Promise<string> {
  const query = text(args, 'query')
  const limit = integer(args, 'limit', { fallback: 8, min: 1, max: 20 })
  const range = args['time_range']
  if (range !== undefined && (typeof range !== 'string' || !['day', 'week', 'month', 'year'].includes(range))) {
    throw new ToolError('`time_range` must be day, week, month or year')
  }
  const url = new URL('/search', (await services()).searxng)
  url.searchParams.set('q', query)
  url.searchParams.set('format', 'json')
  if (range !== undefined) url.searchParams.set('time_range', range)
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new ToolError(`search failed with HTTP ${String(response.status)}`)
  const body = object(await response.json())
  const seen = new Set<string>()
  const results: SearchResult[] = []
  for (const entry of array(body['results'])) {
    const result = searchResult(entry)
    if (!result || seen.has(result.url)) continue
    seen.add(result.url)
    results.push(result)
    if (results.length === limit) break
  }
  if (results.length === 0) {
    const failing = array(body['unresponsive_engines']).map(entry => array(entry).map(string).join(': ')).join('; ')
    return `No results for "${query}".${failing ? ` Engines that did not answer: ${failing}.` : ''} Try different terms.`
  }
  const lines = results.map((result, index) => {
    const meta = [result.published, result.engines.join(', ')].filter(Boolean).join(' · ')
    const snippet = result.content.replaceAll(/\s+/g, ' ').trim()
    return `${String(index + 1)}. ${result.title || result.url}\n   ${result.url}${meta ? `\n   (${meta})` : ''}${snippet ? `\n   ${snippet}` : ''}`
  })
  return `Results for "${query}":\n\n${lines.join('\n\n')}\n\nRead the relevant pages with \`scrape\` before answering, and cite their URLs.`
}

export async function scrape(services: () => Promise<Endpoints>, args: Arguments): Promise<string> {
  const target = text(args, 'url')
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new ToolError(`\`url\` is not a valid URL: ${target}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ToolError('`url` must be http or https')
  const start = integer(args, 'start', { fallback: 0, min: 0, max: Number.MAX_SAFE_INTEGER })
  const size = integer(args, 'max_characters', { fallback: 12000, min: 1000, max: 100000 })
  const endpoints = await services()
  const response = await fetch(new URL('/v2/scrape', endpoints.firecrawl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoints.token}` },
    body: JSON.stringify({
      url: parsed.href,
      formats: ['markdown'],
      onlyMainContent: args['full_page'] !== true,
      timeout: 60000,
    }),
    signal: AbortSignal.timeout(90000),
  })
  const body = object(await response.json().catch(() => undefined))
  const data = object(body['data'])
  const metadata = object(data['metadata'])
  if (!response.ok || body['success'] === false) {
    const reason = string(body['error']) ?? string(metadata['error']) ?? `HTTP ${String(response.status)}`
    throw new ToolError(`could not read ${parsed.href}: ${reason}`)
  }
  const markdown = string(data['markdown']) ?? ''
  const title = string(metadata['title'])
  const status = number(metadata['statusCode'])
  const warning = string(data['warning']) ?? string(body['warning'])
  const header = [
    title ? `# ${title}` : undefined,
    `Source: ${string(metadata['url']) ?? string(metadata['sourceURL']) ?? parsed.href}`,
    status !== undefined && status >= 400 ? `HTTP status: ${String(status)}` : undefined,
    warning ? `Warning: ${warning}` : undefined,
  ].filter(Boolean).join('\n')
  if (start >= markdown.length && markdown.length > 0) {
    return `${header}\n\nThe page has ${String(markdown.length)} characters; start=${String(start)} is past the end.`
  }
  const part = markdown.slice(start, start + size)
  const rest = markdown.length - start - part.length
  const range = start > 0 ? `Characters ${String(start)}–${String(start + part.length)} of ${String(markdown.length)}.\n` : ''
  const more = rest > 0 ? `\n\n[${String(rest)} more characters: call scrape again with start=${String(start + part.length)}]` : ''
  return `${header}\n${range}\n${part || '(The page has no readable text.)'}${more}`
}
