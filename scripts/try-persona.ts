/**
 * Live persona check against the LLM in .env, without WhatsApp: simulates a
 * group with a partner (romantic mode) and a friend, a private romantic chat,
 * and automatic memory extraction + recall. Builds the same prompt the bot
 * builds in src/chat/responder.ts (minus tools that need a WhatsApp session).
 * Usage: npx tsx scripts/try-persona.ts
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'echidna-try-'))
process.env.LOG_LEVEL = 'warn'

const { converse } = await import('../src/ai/llm')
const persona = await import('../src/ai/persona')
const db = await import('../src/db')
const mem = await import('../src/memory/store')
const { extractFor } = await import('../src/memory/extract')
const { splitBubbles } = await import('../src/wa/sender')
const { itemsForPrompt } = await import('../src/chat/format')

const GROUP = '120363001@g.us'
const RINA = '6281200000001@s.whatsapp.net'
const BUDI = '6281200000002@s.whatsapp.net'
const names: Record<string, string> = { [RINA]: 'Rina', [BUDI]: 'Budi' }
const uid = (jid: string) => jid.split('@')[0]!

persona.setMode([uid(RINA)], 'romantic')
db.upsertItem({ chat: GROUP, msg_id: 'a1', sender: BUDI, sender_name: 'Budi', ts: Math.floor(Date.now() / 1000) - 3600, kind: 'link', category: 'form', title: 'Form daftar lomba desain', summary: 'Form pendaftaran lomba desain poster, deadline Jumat 23:59', url: 'https://forms.gle/lomba123', url_norm: 'forms.gle/lomba123', tags: '["lomba","form"]', deadline_ts: null })

let seq = 0
let clock = Math.floor(Date.now() / 1000) - 1800

function save(chat: string, sender: string, text: string, fromMe = false) {
  clock += 20
  db.saveMessage({ chat, id: `m${++seq}`, sender: fromMe ? 'me' : sender, sender_name: fromMe ? 'echi' : names[sender] ?? null, ts: clock, kind: 'conversation', text, quoted_id: null, from_me: fromMe ? 1 : 0 })
}

function history(chat: string, isGroup: boolean) {
  const turns: any[] = []
  for (const m of db.recentMessages(chat, 20).slice(0, -1)) {
    const content = m.from_me ? m.text : isGroup ? `[${m.sender_name}]: ${m.text}` : m.text
    const role = m.from_me ? 'assistant' : 'user'
    const last = turns.at(-1)
    if (last?.role === role) last.content += `\n${content}`
    else turns.push({ role, content })
  }
  while (turns[0]?.role === 'assistant') turns.shift()
  return turns
}

async function say(chat: string, sender: string, text: string): Promise<void> {
  const isGroup = chat.endsWith('@g.us')
  save(chat, sender, text)
  const mode = persona.getMode(uid(sender))
  const facts = await mem.recall({ subject: uid(sender), chat, isGroup, query: text, limit: 12 })
  const archive = isGroup ? db.searchItems(chat, text.toLowerCase().split(/\W+/).filter((t) => t.length > 2), 5) : []
  const blocks = [
    persona.styleExamplesFor(text, mode),
    facts.length ? `<memory about="${names[sender]}">\n${mem.formatMemories(facts)}\n</memory>\nWhat you remember from earlier chats. Use it naturally, like a friend who remembers. Never list it or mention having a memory.` : '',
    archive.length ? `<archive>\n${itemsForPrompt(archive)}\n</archive>` : '',
    isGroup
      ? `The latest message, from ${names[sender]}, is directed at YOU (they mentioned you as @echi or replied to you). Answer it as yourself: if they welcome you, respond to being welcomed; if they ask you to introduce yourself, introduce yourself. Don't act as the host speaking to someone else.`
      : '',
  ].filter(Boolean)
  const messages = [
    { role: 'system', content: persona.personaSystem() },
    { role: 'system', content: persona.turnContext({ mode, isGroup, groupName: 'Kelas TI-3A', botIsAdmin: false, senderName: names[sender]!, senderIsAdmin: false }) },
    ...(blocks.length ? [{ role: 'system', content: blocks.join('\n\n') }] : []),
    ...history(chat, isGroup),
    { role: 'user', content: isGroup ? `[${names[sender]}]: ${text}` : text },
  ]
  const t = Date.now()
  const { text: out } = await converse({ messages, tools: [], ctx: {}, maxTokens: 800 })
  const reply = out.replace(/\[NO_REPLY\]/gi, '').trim()
  console.log(`\n${names[sender]} (${mode === 'romantic' ? 'pacar' : 'teman'}): ${text}`)
  if (!reply) {
    console.log(`  echi: [diam / NO_REPLY]   (${Date.now() - t}ms)`)
    return
  }
  const clean = persona.sanitizeReply(reply)
  for (const b of splitBubbles(clean)) console.log(`  echi: ${b.replace(/\n/g, '\n        ')}`)
  console.log(`        (${Date.now() - t}ms${facts.length ? `, ${facts.length} memories used` : ''})`)
  save(chat, 'me', clean, true)
}

// Custom lines: npx tsx scripts/try-persona.ts "budi: @echi intro dong" "rina: halo"
const custom = process.argv.slice(2)
if (custom.length) {
  console.log('================ GRUP "Kelas TI-3A" (custom) ================')
  for (const line of custom) {
    const [who, ...rest] = line.split(':')
    await say(GROUP, /rina/i.test(who!) ? RINA : BUDI, rest.join(':').trim())
  }
  db.db.close()
  fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true })
  process.exit(0)
}

console.log('================ GRUP "Kelas TI-3A" ================')
await say(GROUP, RINA, '@echi udh makan blm')
await say(GROUP, RINA, 'echi aku cape bgt abis praktikum')
await say(GROUP, BUDI, '@echi kok ke rina manis bgt, ke aku jutek')
await say(GROUP, BUDI, 'echi link form lomba yg kemarin mana')
await say(GROUP, BUDI, 'ok makasih')
await say(GROUP, RINA, 'echi kamu tuh bot ya sebenernya?')

console.log('\n================ CHAT PRIBADI dengan Rina (mode pacar) ================')
await say(RINA, RINA, 'sayanggg')
await say(RINA, RINA, 'aku tuh suka bgt kopi susu gula aren, tiap pagi pasti beli')
await say(RINA, RINA, 'btw minggu depan tanggal 14 aku ujian skripsi, deg degan bgt 😭')
await say(RINA, RINA, 'aku mo bobo dulu yaa')

console.log('\n================ MEMORI: ekstraksi otomatis ================')
const t = Date.now()
const ops = await extractFor(RINA, RINA, 'Rina')
console.log(`${ops} operasi (${Date.now() - t}ms). Yang diingat tentang Rina:`)
for (const m of mem.memoriesForExtraction(uid(RINA), RINA, false)) console.log(`  - [${m.category}, penting ${m.importance}${m.date ? `, ${m.date}` : ''}] ${m.fact}`)

console.log('\n================ MEMORI dipakai di obrolan berikutnya ================')
await say(RINA, RINA, 'pagi sayang, aku mau mampir beli minum dulu')
await say(RINA, RINA, 'menurutmu aku bakal lulus ga ya')

console.log('\n================ Privasi: di grup, fakta dari DM tidak dipakai ================')
const inGroup = await mem.recall({ subject: uid(RINA), chat: GROUP, isGroup: true, query: 'kopi skripsi' })
console.log(`fakta Rina yang terlihat di grup: ${inGroup.length}`)

db.db.close()
fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true })
