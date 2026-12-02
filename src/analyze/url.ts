import fs from 'node:fs/promises'
import { config } from '../config'
import { cleanup } from '../media/bin'
import { downloaderAvailable, downloadMedia, isMediaUrl } from '../media/downloader'
import { videoFileParts } from './media'
import { log } from '../logger'
import { imagePart, textPart, type Part } from '../ai/llm'
import { pdfParts } from './pdf'
import { safeFetch } from './safeFetch'
import { domainOf } from './urls'

/** What the bot learned about a URL, ready to hand to the LLM as content parts. */
export interface UrlEvidence {
  url: string
  finalUrl: string
  domain: string
  ok: boolean
  status?: number
  title?: string
  description?: string
  blocks: Part[]
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function codePoint(n: number, original: string): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : original
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (m, n) => codePoint(Number(n), m))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => codePoint(parseInt(n, 16), m))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
}

function meta(html: string, names: string[]): string | undefined {
  for (const name of names) {
    const re = new RegExp(
      `<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']|<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`,
      'i',
    )
    const m = re.exec(html)
    const value = m?.[1] ?? m?.[2]
    if (value) return decodeEntities(value).trim()
  }
  return undefined
}

function pageText(html: string, maxChars: number): string {
  const body = html
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(body)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
    .slice(0, maxChars)
}

/** Social-media links: download the actual video/image so the model can watch it. */
async function socialEvidence(url: string): Promise<UrlEvidence | undefined> {
  if (!isMediaUrl(url) || !(await downloaderAvailable())) return undefined
  const res = await downloadMedia(url, { maxSeconds: config.media.maxAnalyzeSeconds, maxBytes: 50 * 1024 * 1024 })
  if ('error' in res) return undefined
  try {
    const label = `Video from ${url}${res.title ? ` titled "${res.title}"` : ''}${res.uploader ? ` by ${res.uploader}` : ''}`
    const blocks: Part[] =
      res.kind === 'video' ? await videoFileParts(res.file, label)
      : res.kind === 'image' && config.llm.vision ? [textPart(`Image from ${url}:`), imagePart(await fs.readFile(res.file), res.mimetype)]
      : [textPart(`${label} (audio only)`)]
    return { url, finalUrl: url, domain: domainOf(url), ok: true, title: res.title, blocks }
  } finally {
    await cleanup(res.file)
  }
}

/** Fetches a URL safely and turns it into evidence parts (page text, image, PDF text, or a social video). */
export async function fetchUrlEvidence(url: string): Promise<UrlEvidence> {
  const domain = domainOf(url)
  const base: UrlEvidence = { url, finalUrl: url, domain, ok: false, blocks: [] }
  const social = await socialEvidence(url).catch((err) => {
    log.warn({ err, url }, 'Social media analysis failed')
    return undefined
  })
  if (social) return social
  try {
    const res = await safeFetch(url, { maxBytes: Math.max(config.limits.maxHtmlBytes, 10 * 1024 * 1024) })
    const type = res.contentType.split(';')[0]!.trim().toLowerCase()
    const evidence: UrlEvidence = { ...base, finalUrl: res.finalUrl, status: res.status, ok: res.status < 400 }

    if (res.status >= 400) {
      evidence.blocks.push(textPart(`URL ${url} returned HTTP ${res.status}; the page could not be read.`))
      return evidence
    }

    if (type.startsWith('image/') && !res.truncated) {
      evidence.blocks.push(textPart(`Image found at ${res.finalUrl}:`), imagePart(res.body, type))
      return evidence
    }

    if (type === 'application/pdf' && !res.truncated) {
      evidence.title = safeDecode(new URL(res.finalUrl).pathname.split('/').pop() || 'document.pdf')
      evidence.blocks.push(...(await pdfParts(res.body, `PDF document at ${res.finalUrl}`)))
      return evidence
    }

    if (type.includes('html') || type.startsWith('text/')) {
      const html = res.body.subarray(0, config.limits.maxHtmlBytes).toString('utf8')
      evidence.title = meta(html, ['og:title', 'twitter:title']) ?? decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim()
      evidence.description = meta(html, ['og:description', 'description', 'twitter:description'])
      const site = meta(html, ['og:site_name'])
      const text = pageText(html, 6_000)
      evidence.blocks.push(
        textPart(
          [
            `<page url="${res.finalUrl}">`,
            site && `site: ${site}`,
            evidence.title && `title: ${evidence.title}`,
            evidence.description && `description: ${evidence.description}`,
            text && `text:\n${text}`,
            '</page>',
          ]
            .filter(Boolean)
            .join('\n'),
        ),
      )
      return evidence
    }

    evidence.blocks.push(textPart(`URL ${res.finalUrl} serves ${type || 'unknown content'}; it was not opened.`))
    return evidence
  } catch (err) {
    log.debug({ err, url }, 'URL fetch failed')
    base.blocks.push(textPart(`URL ${url} could not be opened (${(err as Error).message}). Judge it from the chat context only.`))
    return base
  }
}

/**
 * Liveness check for the dead-link sweep: "gone" only for a definite 404/410,
 * "unknown" for anything that may be our side's problem (DNS, timeouts, 5xx).
 */
export async function linkState(url: string): Promise<'alive' | 'gone' | 'unknown'> {
  try {
    const res = await safeFetch(url, { maxBytes: 64 * 1024, timeoutMs: 8_000 })
    if (res.status === 404 || res.status === 410) return 'gone'
    return res.status < 500 ? 'alive' : 'unknown'
  } catch {
    return 'unknown'
  }
}
