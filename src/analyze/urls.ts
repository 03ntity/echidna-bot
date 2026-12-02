const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+|\b(?:www\.)[^\s<>"'`]+|\b[a-z0-9-]+\.(?:gle|ly|link|me|io|gg|id|co)\/[^\s<>"'`]+/gi

const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|igshid$|si$|ref_src$|mc_eid$|mc_cid$)/i

/** URLs found in free text, with trailing punctuation trimmed. */
export function extractUrls(text: string | undefined): string[] {
  if (!text) return []
  const found = text.match(URL_RE) ?? []
  const urls = found
    .map((u) => u.replace(/[),.;:!?\]]+$/, ''))
    .map((u) => (/^https?:\/\//i.test(u) ? u : `https://${u}`))
    .filter((u) => {
      try {
        new URL(u)
        return true
      } catch {
        return false
      }
    })
  return [...new Set(urls)]
}

/** Canonical form used to detect the same link shared twice. */
export function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw)
    url.hash = ''
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '')
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key)
    }
    url.searchParams.sort()
    // youtu.be/ID and youtube.com/watch?v=ID are the same video.
    if (url.hostname === 'youtu.be') return `youtube.com/watch?v=${url.pathname.slice(1)}`
    let out = `${url.hostname}${url.pathname.replace(/\/+$/, '')}`
    const qs = url.searchParams.toString()
    if (qs) out += `?${qs}`
    return out
  } catch {
    return raw.trim().toLowerCase()
  }
}

export function domainOf(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, '')
  } catch {
    return raw
  }
}
