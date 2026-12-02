import OpenAI from 'openai'
import { config } from '../config'
import { log } from '../logger'

/**
 * Text embeddings from any OpenAI-compatible /embeddings endpoint (OpenAI
 * text-embedding-3-small, Ollama nomic-embed-text, Jina, Voyage via proxy...).
 * Optional: when EMBED_MODEL is empty or the endpoint fails repeatedly,
 * callers fall back to keyword search.
 */

const client = config.embed.model
  ? new OpenAI({ baseURL: config.embed.baseURL, apiKey: config.embed.apiKey || 'not-needed', timeout: 30_000, maxRetries: 1 })
  : undefined

let failures = 0
let pausedUntil = 0
const MAX_FAILURES = 5
const PAUSE_MS = 10 * 60 * 1000

/** Off when not configured, or paused for a while after repeated failures (then retried). */
export function embeddingsEnabled(): boolean {
  return Boolean(client) && Date.now() >= pausedUntil
}

/** Embeds texts in one request. Returns undefined when embeddings are off or the call fails. */
export async function embed(texts: string[]): Promise<Float32Array[] | undefined> {
  if (!embeddingsEnabled() || !texts.length) return undefined
  try {
    const res = await client!.embeddings.create({ model: config.embed.model, input: texts.map((t) => t.slice(0, 4000)) })
    failures = 0
    // Normalize to unit length: similarity scoring assumes it, and not every provider does it.
    return res.data
      .sort((a, b) => a.index - b.index)
      .map((d) => {
        const v = Float32Array.from(d.embedding as number[])
        const norm = Math.hypot(...v) || 1
        for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm
        return v
      })
  } catch (err) {
    failures++
    if (failures >= MAX_FAILURES) {
      pausedUntil = Date.now() + PAUSE_MS
      failures = 0
    }
    log.warn({ err: (err as Error).message }, pausedUntil > Date.now() ? 'Embeddings paused for 10 minutes after repeated failures' : 'Embedding request failed')
    return undefined
  }
}

export async function embedOne(text: string): Promise<Float32Array | undefined> {
  return (await embed([text]))?.[0]
}
