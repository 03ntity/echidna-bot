/**
 * Live check of semantic memory recall and archive search with the embedding
 * model in .env. Queries deliberately share no words with the stored facts,
 * so only meaning-based search can find them.
 * Usage: npx tsx scripts/try-semantic.ts
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'echidna-sem-'))
process.env.LOG_LEVEL = 'warn'

const { config } = await import('../src/config')
const db = await import('../src/db')
const mem = await import('../src/memory/store')
const { indexItems, searchArchive } = await import('../src/memory/archive')

if (!config.embed.model) throw new Error('EMBED_MODEL is not set in .env')
console.log(`embedding model: ${config.embed.model}\n`)

const DM = '6281200000001@s.whatsapp.net'
const subject = '6281200000001'
const facts = [
  ['suka banget kopi susu gula aren, tiap pagi pasti beli', 'preference'],
  ['ujian skripsi tanggal 14 desember, deg-degan', 'event'],
  ['punya kucing oren namanya mochi', 'relationship'],
  ['kerja part time di warung bakso tiap weekend', 'routine'],
  ['takut ketinggian', 'feeling'],
  ['lagi belajar main gitar', 'goal'],
] as const
let t = Date.now()
await mem.addMemories(facts.map(([fact, category]) => ({ subject, subjectName: 'Rina', chat: DM, fact, category, importance: 3 })))
console.log(`indexed ${facts.length} memories in ${Date.now() - t}ms`)

let pass = 0
let total = 0
async function check(label: string, query: string, expect: string, run: (q: string) => Promise<string[]>) {
  total++
  const t0 = Date.now()
  const got = await run(query)
  const ok = got[0]?.includes(expect) ?? false
  if (ok) pass++
  console.log(`${ok ? 'OK  ' : 'MISS'} [${label}] "${query}"\n       → ${got[0] ?? '(nothing)'}   (${Date.now() - t0}ms)`)
}

console.log('\n--- memory recall (no shared words) ---')
const recallTop = async (q: string) => (await mem.recall({ subject, chat: DM, isGroup: false, query: q, limit: 3 })).map((m) => m.fact)
await check('memory', 'mau beli minum apa ya pagi ini', 'kopi', recallTop)
await check('memory', 'hewan peliharaanmu gimana kabarnya', 'kucing', recallTop)
await check('memory', 'kapan sidang akhir kuliahmu', 'skripsi', recallTop)
await check('memory', 'naik bianglala yuk nanti malam', 'ketinggian', recallTop)
await check('memory', 'sabtu minggu sibuk ngapain', 'bakso', recallTop)
await check('memory', 'udah bisa kunci C belum', 'gitar', recallTop)

console.log('\n--- archive search (no shared words) ---')
const GROUP = '120363001@g.us'
const now = Math.floor(Date.now() / 1000)
const items = [
  ['File Figma poster bazar', 'desain poster untuk acara bazar sekolah', 'https://figma.com/file/abc', 'desain'],
  ['Form iuran kas bulanan', 'bayar iuran kas kelas lewat form ini', 'https://forms.gle/kas', 'keuangan'],
  ['Materi kalkulus week 3', 'pdf turunan dan integral', 'https://drive.google.com/x', 'materi'],
  ['Link zoom rapat panitia', 'rapat sabtu jam 10', 'https://zoom.us/j/123', 'meeting'],
].map(([title, summary, url, category], i) =>
  db.upsertItem({ chat: GROUP, msg_id: `i${i}`, sender: 'x', sender_name: 'Andi', ts: now, kind: 'link', category, title, summary, url, url_norm: url, tags: '[]', deadline_ts: null }).item,
)
t = Date.now()
await indexItems(items)
console.log(`indexed ${items.length} archive items in ${Date.now() - t}ms`)
const archiveTop = async (q: string) => (await searchArchive(GROUP, q, 3)).map((i) => i.title)
await check('archive', 'gambar rancangan buat event', 'Figma', archiveTop)
await check('archive', 'transfer duit bulanan kelas', 'iuran', archiveTop)
await check('archive', 'catatan matematika diferensial', 'kalkulus', archiveTop)
await check('archive', 'video call meeting organizer', 'zoom', archiveTop)

console.log(`\n${pass}/${total} found by meaning`)
db.db.close()
fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true })
