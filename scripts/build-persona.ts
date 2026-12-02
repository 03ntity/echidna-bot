/**
 * Builds a persona few-shot bank from WhatsApp chat exports.
 *
 * Export a chat in WhatsApp (chat > More > Export chat > Without media), unzip it, then:
 *
 *   npx tsx scripts/build-persona.ts --chat _chat.txt --me "Your Name" --censor "Alice,Bob,Jakarta"
 *
 * Writes <out>/examples.jsonl (context -> reply pairs in the voice of --me) and
 * <out>/style-stats.json (numbers to copy into persona.md). Both files hold real
 * chats, so they are git-ignored; never commit them.
 *
 * Options:
 *   --chat <file>        WhatsApp .txt export (repeatable). Android and iOS formats are supported.
 *   --me <name>          Sender name to learn from, exactly as in the export (repeatable, e.g. old names).
 *   --censor <a,b,...>   Words to hide (names, nicknames, places). Messages containing them are dropped.
 *   --out <dir>          Output folder (default: PERSONA_DIR or ./persona).
 *   --context <n>        Previous messages kept as context (default 3).
 *   --max-gap <hours>    Context older than this before a reply is dropped (default 6).
 *   --romantic <regex>   Pattern that marks an exchange as romantic (default: common Indonesian/English pet names).
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    chat: { type: 'string', multiple: true },
    me: { type: 'string', multiple: true },
    censor: { type: 'string', multiple: true },
    out: { type: 'string' },
    context: { type: 'string', default: '3' },
    'max-gap': { type: 'string', default: '6' },
    romantic: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})

if (values.help || !values.chat?.length || !values.me?.length) {
  console.log('Usage: npx tsx scripts/build-persona.ts --chat _chat.txt --me "Your Name" [--censor "a,b"] [--out persona]')
  process.exit(values.help ? 0 : 1)
}

const outDir = path.resolve(values.out || process.env.PERSONA_DIR || 'persona')
const contextSize = Math.max(1, Number(values.context) || 3)
const maxGapMs = Math.max(0.5, Number(values['max-gap']) || 6) * 3_600_000
const me = new Set(values.me.map((n) => n.trim().toLowerCase()))

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const censorWords = (values.censor ?? []).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean)
const CENSOR = censorWords.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${censorWords.map(escape).join('|')})(?![\\p{L}\\p{N}])`, 'iu') : null

const ROMANTIC = new RegExp(
  values.romantic ||
    String.raw`s+a+y+a+n+g|c+a+y+a+n+g|\ba+y+a+n+g|cinta|kangen|peluk|cium|muach|mwah|\bbeb+i*\b|\bbub+\b|baby|honey|darling|pacar|❤|♡|🥺|<3`,
  'iu',
)

// ---------- parsing ----------

interface Line {
  at: number
  who: string
  text: string
}

// iOS:     [24/12/25, 21.05.33] Name: text
// Android: 24/12/25, 21.05 - Name: text   (also "12/24/25, 9:05 PM - Name: text")
const HEADER =
  /^‎?\[?(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4}),?\s+(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?\s*([AaPp]\.?\s?[Mm]\.?)?\]?\s*(?:-\s)?([^:]{1,80}?):\s([\s\S]*)$/

function toTime(a: string, b: string, c: string, h: string, m: string, s: string | undefined, ampm: string | undefined): number {
  let [day, month, year] = [Number(a), Number(b), Number(c)]
  if (a.length === 4) [year, month, day] = [Number(a), Number(b), Number(c)]
  else if (month > 12) [day, month] = [month, day] // US order (month/day)
  if (year < 100) year += 2000
  let hour = Number(h)
  if (ampm) {
    const pm = /p/i.test(ampm)
    if (pm && hour < 12) hour += 12
    if (!pm && hour === 12) hour = 0
  }
  const t = Date.UTC(year, month - 1, day, hour, Number(m), Number(s ?? 0))
  return Number.isFinite(t) ? t : 0
}

function parseExport(file: string): Line[] {
  const lines: Line[] = []
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const clean = raw.replace(/[‎‏ ]/g, (c) => (c === ' ' ? ' ' : ''))
    const m = HEADER.exec(clean)
    if (m) {
      lines.push({ at: toTime(m[1]!, m[2]!, m[3]!, m[4]!, m[5]!, m[6], m[7]), who: m[8]!.trim(), text: m[9]! })
    } else if (lines.length && clean) {
      lines[lines.length - 1]!.text += `\n${clean}`
    }
  }
  return lines
}

// System notices, media placeholders, deleted/edited markers and calls (English + Indonesian exports).
const SKIP =
  /(end-to-end|terenkripsi|<media omitted>|<media tidak disertakan>|<attached:|<terlampir:|omitted$|tidak disertakan|this message was deleted|pesan ini (telah )?dihapus|you deleted this message|missed (voice|video) call|panggilan (suara|video)|^null$|\.vcf|\(file attached\)|\(file terlampir\))/i
const EDITED = /\s*<(this message was edited|pesan ini (telah )?diedit)>\s*$/i
const URL = /https?:\/\/|www\./i
const CONTACT = /\+?\d[\d\s-]{8,}\d|[\w.+-]+@[\w-]+\.[\w.]+/

/** Cleans one message; undefined = unusable (system notice, link, contact data, or still names someone after censoring). */
function clean(text: string): string | undefined {
  let t = text.replace(EDITED, '').trim()
  if (!t || SKIP.test(t) || URL.test(t) || CONTACT.test(t)) return undefined
  t = t.replace(/@\S+/g, '').trim() // mentions are names or numbers
  if (CENSOR?.test(t)) return undefined
  return t || undefined
}

// ---------- build ----------

interface Example {
  context: Array<{ who: 'aku' | 'lawan'; text: string }>
  reply: string
  romantic: boolean
}

const exportsByFile = values.chat.map((file) => {
  const lines = parseExport(path.resolve(file))
  console.log(`${file}: ${lines.length} messages`)
  return lines
})
const speakers = new Set(exportsByFile.flat().map((l) => l.who))
const missing = [...me].filter((name) => ![...speakers].some((s) => s.toLowerCase() === name))
if (missing.length) {
  console.error(`No messages from ${missing.join(', ')}. Senders in the export: ${[...speakers].slice(0, 20).join(', ')}`)
  process.exit(1)
}

const examples: Example[] = []
const seen = new Set<string>()
const mine: string[] = []
for (const lines of exportsByFile) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!me.has(line.who.toLowerCase())) continue
    const reply = clean(line.text)
    if (!reply) continue
    mine.push(reply)
    const context: Example['context'] = []
    for (let j = i - 1; j >= 0 && context.length < contextSize; j--) {
      const prev = lines[j]!
      if (line.at && prev.at && line.at - prev.at > maxGapMs) break
      const text = clean(prev.text)
      if (text) context.unshift({ who: me.has(prev.who.toLowerCase()) ? 'aku' : 'lawan', text })
    }
    if (!context.some((c) => c.who === 'lawan')) continue // a reply needs someone to reply to
    const key = `${context.at(-1)!.text.toLowerCase()}\u0000${reply.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    examples.push({ context, reply, romantic: ROMANTIC.test(reply) || context.some((c) => ROMANTIC.test(c.text)) })
  }
}

if (!examples.length) {
  console.error('No usable exchanges found. Check --me and the export format.')
  process.exit(1)
}

// ---------- stats ----------

const EMOJI = /\p{Extended_Pictographic}/gu
const HAS_EMOJI = /\p{Extended_Pictographic}/u
const pct = (n: number) => Math.round((n / mine.length) * 1000) / 10
const wordCounts = mine.map((t) => t.split(/\s+/).filter(Boolean).length).sort((a, b) => a - b)
const count = <T,>(items: T[]) => [...items.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<T, number>())].sort((a, b) => b[1] - a[1])
const stats = {
  n_messages: mine.length,
  n_examples: examples.length,
  n_romantic: examples.filter((e) => e.romantic).length,
  median_words: wordCounts[Math.floor(wordCounts.length / 2)],
  p90_words: wordCounts[Math.floor(wordCounts.length * 0.9)],
  pct_starts_lower: pct(mine.filter((t) => /^\p{Ll}/u.test(t)).length),
  pct_ends_period: pct(mine.filter((t) => /[^.]\.$/.test(t)).length),
  pct_has_question_mark: pct(mine.filter((t) => t.includes('?')).length),
  pct_all_caps: pct(mine.filter((t) => /\p{Lu}/u.test(t) && t === t.toUpperCase()).length),
  pct_with_emoji: pct(mine.filter((t) => HAS_EMOJI.test(t)).length),
  top_emoji: count(mine.flatMap((t) => t.match(EMOJI) ?? [])).slice(0, 15),
  top_words: count(mine.flatMap((t) => t.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1))).slice(0, 60),
}

fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(path.join(outDir, 'examples.jsonl'), examples.map((e) => JSON.stringify(e)).join('\n') + '\n')
fs.writeFileSync(path.join(outDir, 'style-stats.json'), JSON.stringify(stats, null, 2) + '\n')

console.log(`\nWrote ${examples.length} examples (${stats.n_romantic} romantic) to ${path.join(outDir, 'examples.jsonl')}`)
console.log(
  `Style: median ${stats.median_words} words · ${stats.pct_starts_lower}% lowercase start · ${stats.pct_ends_period}% end with "." · ` +
    `${stats.pct_has_question_mark}% use "?" · ${stats.pct_with_emoji}% emoji (${stats.top_emoji.slice(0, 5).map(([e]) => e).join(' ')})`,
)
console.log('Copy these numbers into the "Key numbers" table of persona.md, then restart the bot.')
console.log('Read a few examples before using them: censoring is automatic but not perfect.')
