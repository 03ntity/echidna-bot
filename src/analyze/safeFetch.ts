import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { LookupFunction } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { Writable } from 'node:stream'
import zlib from 'node:zlib'

/**
 * Fetches a URL that came from a chat member without letting it reach the
 * bot's own network (SSRF). Every hop, redirects included, is resolved through
 * a lookup that rejects private, loopback, link-local and reserved addresses,
 * and the check runs on the address the socket actually connects to. Each hop
 * also has a hard total deadline, so a slow or broken server cannot stall the bot.
 */

const blocked = new net.BlockList()
for (const [net4, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net4, prefix, 'ipv4')
}
for (const [net6, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32],
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
  // IPv4-mapped (::ffff:0:0/96) is NOT listed: Node's BlockList would then match every
  // IPv4 address. Mapped addresses are unwrapped and checked as IPv4 in isBlockedAddress.
] as const) {
  blocked.addSubnet(net6, prefix, 'ipv6')
}

/** Unwraps IPv4-mapped IPv6 in either notation (::ffff:127.0.0.1 or ::ffff:7f00:1). */
function mappedIPv4(ip: string): string | undefined {
  const lower = ip.toLowerCase()
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)
  if (dotted) return dotted[1]
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex) {
    const hi = parseInt(hex[1]!, 16)
    const lo = parseInt(hex[2]!, 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  return undefined
}

export function isBlockedAddress(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, '')
  if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4')
  if (net.isIPv6(ip)) {
    const v4 = mappedIPv4(ip)
    if (v4) return blocked.check(v4, 'ipv4')
    return blocked.check(ip, 'ipv6')
  }
  return true
}

const safeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0)
    const list = addresses as dns.LookupAddress[]
    const allowed = list.filter((a) => !isBlockedAddress(a.address))
    if (!allowed.length) {
      return callback(Object.assign(new Error(`Blocked address for ${hostname}`), { code: 'EBLOCKED' }), '', 0)
    }
    if ((options as dns.LookupOptions).all) return (callback as any)(null, allowed)
    callback(null, allowed[0]!.address, allowed[0]!.family)
  })
}

export interface FetchResult {
  finalUrl: string
  status: number
  contentType: string
  body: Buffer
  truncated: boolean
}

interface SafeFetchOptions {
  maxBytes: number
  /** Total time allowed per hop (connect + headers + body). */
  timeoutMs?: number
  maxRedirects?: number
  method?: 'GET' | 'HEAD'
}

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions): Promise<FetchResult> {
  let url = new URL(rawUrl)
  const maxRedirects = opts.maxRedirects ?? 5
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported protocol ${url.protocol}`)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    // IP literals never go through DNS lookup, so they are checked here.
    if (net.isIP(host) && isBlockedAddress(host)) throw new Error('Blocked address')
    const res = await requestOnce(url, opts)
    if (res.location) {
      url = new URL(res.location, url)
      continue
    }
    return { ...res.result, finalUrl: url.toString() }
  }
  throw new Error('Too many redirects')
}

interface HopResult {
  location?: string
  result: Omit<FetchResult, 'finalUrl'>
}

function requestOnce(url: URL, opts: SafeFetchOptions): Promise<HopResult> {
  const lib = url.protocol === 'https:' ? https : http
  const timeoutMs = opts.timeoutMs ?? 12_000
  return new Promise<HopResult>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      fn()
    }
    const req = lib.request(
      url,
      {
        method: opts.method ?? 'GET',
        lookup: safeLookup,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,application/pdf,image/*;q=0.9,*/*;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'id,en;q=0.8',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = res.headers.location
        if (status >= 300 && status < 400 && location) {
          res.resume()
          return finish(() => resolve({ location, result: { status, contentType: '', body: Buffer.alloc(0), truncated: false } }))
        }

        const chunks: Buffer[] = []
        let size = 0
        let truncated = false
        const sink = new Writable({
          write(chunk: Buffer, _enc, done) {
            const room = opts.maxBytes - size
            if (room <= 0) {
              truncated = true
              return done(new Error('size limit'))
            }
            chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk)
            size += Math.min(chunk.length, room)
            if (chunk.length > room) {
              truncated = true
              return done(new Error('size limit'))
            }
            done()
          },
        })
        const encoding = String(res.headers['content-encoding'] ?? '')
        const decoder =
          encoding === 'gzip' ? zlib.createGunzip() :
          encoding === 'deflate' ? zlib.createInflate() :
          encoding === 'br' ? zlib.createBrotliDecompress() : undefined
        // pipeline forwards errors from every stage, so a cut-off body can no longer hang the promise.
        const flow = decoder ? pipeline(res, decoder, sink) : pipeline(res, sink)
        const contentType = String(res.headers['content-type'] ?? '')
        flow.then(
          () => finish(() => resolve({ result: { status, contentType, body: Buffer.concat(chunks), truncated } })),
          (err) => {
            req.destroy()
            // Hitting the size limit is a normal, truncated result; anything else is a failure.
            if (truncated) finish(() => resolve({ result: { status, contentType, body: Buffer.concat(chunks), truncated } }))
            else finish(() => reject(err))
          },
        )
      },
    )
    const deadline = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`))
      finish(() => reject(new Error(`Request timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    req.on('error', (err) => finish(() => reject(err)))
    req.end()
  })
}
