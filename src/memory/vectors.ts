import * as sqliteVec from 'sqlite-vec'
import { config } from '../config'
import { db } from '../db'
import { log } from '../logger'

/**
 * Named vector indexes on top of sqlite-vec, stored in the bot's own SQLite
 * file. Each index is a vec0 table keyed by the owning row's id and
 * partitioned (per person for memories, per chat for the archive), so a
 * nearest-neighbour query only ever looks inside one partition instead of
 * taking a global top-K and filtering it afterwards.
 *
 * The vector size is learned from the first embedding; switching EMBED_MODEL
 * (or the index layout version) drops the index so it is rebuilt.
 */

const LAYOUT = 'v2-partitioned'

let loaded = false
try {
  sqliteVec.load(db)
  loaded = true
} catch (err) {
  log.warn({ err: (err as Error).message }, 'sqlite-vec could not be loaded; semantic search is off')
}

db.exec(`CREATE TABLE IF NOT EXISTS vec_meta (name TEXT PRIMARY KEY, dims INTEGER NOT NULL, model TEXT NOT NULL)`)

export function vectorsAvailable(): boolean {
  return loaded
}

const ready = new Set<string>()
const signature = () => `${config.embed.model}|${LAYOUT}`

function ensureIndex(name: string, dims: number): boolean {
  if (!loaded) return false
  if (ready.has(name)) return true
  const meta = db.prepare(`SELECT dims, model FROM vec_meta WHERE name = ?`).get(name) as { dims: number; model: string } | undefined
  if (meta && (meta.dims !== dims || meta.model !== signature())) {
    log.info({ name, from: meta.model, to: signature() }, 'Vector index layout or model changed; rebuilding')
    db.exec(`DROP TABLE IF EXISTS ${name}_vec`)
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name}_vec USING vec0(part TEXT PARTITION KEY, embedding float[${dims}])`)
  db.prepare(`INSERT INTO vec_meta (name, dims, model) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET dims = excluded.dims, model = excluded.model`).run(name, dims, signature())
  ready.add(name)
  return true
}

/** True when the index exists with the current model and layout (otherwise rows need (re)indexing). */
export function indexCurrent(name: string): boolean {
  const meta = db.prepare(`SELECT model FROM vec_meta WHERE name = ?`).get(name) as { model: string } | undefined
  return Boolean(meta && meta.model === signature() && hasIndex(name))
}

export function upsertVector(name: string, id: number, part: string, vector: Float32Array): void {
  if (!ensureIndex(name, vector.length)) return
  db.prepare(`DELETE FROM ${name}_vec WHERE rowid = ?`).run(BigInt(id))
  db.prepare(`INSERT INTO ${name}_vec (rowid, part, embedding) VALUES (?, ?, ?)`).run(BigInt(id), part, vector)
}

export function deleteVector(name: string, id: number): void {
  if (!loaded || !hasIndex(name)) return
  db.prepare(`DELETE FROM ${name}_vec WHERE rowid = ?`).run(BigInt(id))
}

function hasIndex(name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(`${name}_vec`))
}

/** Ids already indexed, for backfills. */
export function indexedIds(name: string): Set<number> {
  if (!loaded || !indexCurrent(name)) return new Set()
  return new Set((db.prepare(`SELECT rowid AS id FROM ${name}_vec`).all() as Array<{ id: number | bigint }>).map((r) => Number(r.id)))
}

/**
 * Nearest rows inside one partition, nearest first, with cosine similarity
 * (vectors are unit length, so cos = 1 - d²/2).
 */
export function nearest(name: string, part: string, vector: Float32Array, k: number): Array<{ id: number; similarity: number }> {
  if (!loaded || !hasIndex(name) || !ensureIndex(name, vector.length)) return []
  const rows = db
    .prepare(`SELECT rowid AS id, distance FROM ${name}_vec WHERE embedding MATCH ? AND k = ? AND part = ? ORDER BY distance`)
    .all(vector, Math.min(k, 4096), part) as Array<{ id: number | bigint; distance: number }>
  return rows.map((r) => ({ id: Number(r.id), similarity: 1 - r.distance ** 2 / 2 }))
}
