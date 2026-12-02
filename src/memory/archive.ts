import { embed, embeddingsEnabled, embedOne } from '../ai/embed'
import { db, searchItems, type Item } from '../db'
import { log } from '../logger'
import { indexedIds, nearest, upsertVector } from './vectors'

/**
 * Semantic search over the group archive: "link desain" finds the Figma item
 * even without shared words. Falls back to keyword search without embeddings.
 */

const VEC = 'items'
/** Below this cosine similarity a semantic hit is treated as unrelated. */
const MIN_SIMILARITY = 0.45
/** And it must be close to the best hit, so one good match does not drag weak ones along. */
const MAX_GAP_FROM_BEST = 0.12

const STOPWORDS = new Set(
  'yang dan di ke dari ini itu ada aja ya ga gak nggak tidak kah sih dong deh nih tuh aku kamu km ak lu gue gw apa mana kapan siapa gimana kenapa link linknya tolong kirim cari minta yg sama buat untuk'.split(' '),
)

export function searchTerms(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2 && !STOPWORDS.has(t)))].slice(0, 12)
}

/** Does this message look like someone asking for something that was shared before? */
export const ASKS_FOR_ARCHIVE =
  /\b(link|linknya|file|form|formulir|materi|tugas|deadline|dl|pengumuman|info|jadwal|zoom|meet|gmeet|drive|pdf|dokumen|rekap|catatan|kemarin|tadi|yg dikirim|yang dikirim|share|dishare|mana)\b/i

/** Text that represents an item for embedding: meaning-bearing words only (full URLs are noise; the domain is kept). */
function itemText(item: Item): string {
  let domain = ''
  try {
    domain = item.url ? new URL(item.url).hostname.replace(/^www\./, '') : ''
  } catch {
    // keep empty
  }
  const tags = (JSON.parse(item.tags || '[]') as string[]).join(', ')
  return `[${item.kind}${item.category ? '/' + item.category : ''}] ${item.title}. ${item.summary}${tags ? ` (${tags})` : ''}${domain ? ` (${domain})` : ''}`
}

/** Embeds newly archived items (fire-and-forget from the capture path). */
export async function indexItems(items: Item[]): Promise<void> {
  if (!embeddingsEnabled() || !items.length) return
  const vectors = await embed(items.map(itemText))
  if (!vectors) return
  items.forEach((item, i) => upsertVector(VEC, item.id, item.chat, vectors[i]!))
}

/** Items not embedded yet (archived before embeddings were set up, or the model changed). */
export async function backfillItemVectors(batch = 50): Promise<void> {
  if (!embeddingsEnabled()) return
  const done = indexedIds(VEC)
  const rows = (db.prepare(`SELECT * FROM items ORDER BY id DESC`).all() as Item[]).filter((i) => !done.has(i.id)).slice(0, batch)
  if (rows.length) {
    await indexItems(rows)
    log.debug({ n: rows.length }, 'Backfilled archive vectors')
  }
}

export async function searchArchive(chat: string, query: string, limit = 8): Promise<Item[]> {
  const keyword = searchItems(chat, searchTerms(query), limit)
  const vector = query.trim() ? await embedOne(query) : undefined
  if (!vector) return keyword
  const hits = nearest(VEC, chat, vector, limit * 3)
  const best = hits[0]?.similarity ?? 0
  const good = hits.filter((h) => h.similarity >= MIN_SIMILARITY && h.similarity >= best - MAX_GAP_FROM_BEST)
  if (!good.length) return keyword
  const rank = new Map(good.map((h, i) => [h.id, i]))
  const semantic = db.prepare(`SELECT * FROM items WHERE chat = ? AND id IN (${good.map((h) => h.id).join(',')})`).all(chat) as Item[]
  semantic.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
  // Interleave: best semantic first, keyword hits fill in what embeddings missed.
  const out = new Map<number, Item>()
  for (let i = 0; out.size < limit && (i < semantic.length || i < keyword.length); i++) {
    if (semantic[i]) out.set(semantic[i]!.id, semantic[i]!)
    if (keyword[i] && out.size < limit) out.set(keyword[i]!.id, keyword[i]!)
  }
  return [...out.values()].slice(0, limit)
}
