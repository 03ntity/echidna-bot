/**
 * Offline smoke test: exercises everything that does not need a WhatsApp
 * session. Run with `npx tsx scripts/smoke.ts` (uses a throwaway data dir).
 *
 * By default the LLM client talks to an in-process fake OpenAI-compatible
 * server. Pass --llm to instead make a few small real calls to the endpoint
 * configured in .env.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'echidna-smoke-'))
process.env.LOG_LEVEL = 'warn'
const REAL_LLM = process.argv.includes('--llm')

// --- Fake OpenAI-compatible endpoint: rejects json_schema so the auto fallback is exercised ---
const seen: Array<Record<string, any>> = []
// Audio fixtures for the fake speech/transcription endpoints.
const { execFileSync } = await import('node:child_process')
const ffmpegBin = (await import('ffmpeg-static')).default as unknown as string
const fixtureMp3 = path.join(process.env.DATA_DIR!, 'tone.mp3')
execFileSync(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', fixtureMp3])

const fake = http.createServer((req, res) => {
  if (req.url?.endsWith('/audio/speech')) {
    req.resume()
    res.setHeader('content-type', 'audio/mpeg')
    return res.end(fs.readFileSync(fixtureMp3))
  }
  if (req.url?.endsWith('/embeddings')) {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      // Deterministic bag-of-words vectors: texts sharing words end up close.
      const inputs = ([] as string[]).concat(JSON.parse(body).input)
      const data = inputs.map((text, index) => {
        const v = new Array(64).fill(0)
        for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2)) {
          let h = 0
          for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0
          v[h % 64] += 1
        }
        const norm = Math.hypot(...v) || 1
        return { object: 'embedding', index, embedding: v.map((x) => x / norm) }
      })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ object: 'list', data, model: 'fake-embed', usage: { prompt_tokens: 1, total_tokens: 1 } }))
    })
    return
  }
  if (req.url?.endsWith('/audio/transcriptions')) {
    req.resume()
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ text: 'halo echi apa kabar' }))
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const json = JSON.parse(body || '{}')
    seen.push(json)
    res.setHeader('content-type', 'application/json')
    if (json.response_format?.type === 'json_schema') {
      res.statusCode = 400
      return res.end(JSON.stringify({ error: { message: 'response_format json_schema is not supported', type: 'invalid_request_error' } }))
    }
    const last = json.messages?.at(-1)
    // Tool-calling script: a request offering tools whose last turn asks for a reminder gets a tool call back.
    if (json.tools?.length && last?.role === 'user' && /ingetin/.test(JSON.stringify(last.content))) {
      return res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', created: 0, model: json.model,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'echo_tool', arguments: JSON.stringify({ note: 'minum obat' }) } },
        ] } }],
      }))
    }
    const isMemory = /long-term memory/.test(JSON.stringify(json.messages?.[0]?.content ?? ''))
    const content = json.response_format?.type === 'json_object' && isMemory
      ? JSON.stringify({ operations: /aku suka kopi susu gula aren/.test(JSON.stringify(json.messages)) ? [
          { op: 'add', id: null, fact: 'suka kopi susu gula aren', category: 'preference', importance: 3, date: null },
          { op: 'add', id: null, fact: 'ulang tahun hari ini', category: 'identity', importance: 5, date: process.env.SMOKE_TODAY_MMDD },
        ] : [] })
      : json.response_format?.type === 'json_object'
      ? JSON.stringify({ keep: 'link drive dan pengumuman', ignore: 'meme', digest_cron: '0 17 * * 5' })
      : last?.role === 'tool' ? `oke (${last.content})`
      : /\bok\b/.test(JSON.stringify(last?.content)) ? '[NO_REPLY]'
      : 'ada nih\nhttps://forms.gle/abc'
    res.end(JSON.stringify({
      id: 'x', object: 'chat.completion', created: 0, model: json.model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    }))
  })
})
if (!REAL_LLM) {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`
  process.env.LLM_API_KEY = 'test'
  process.env.LLM_MODEL = 'fake-model'
  process.env.LLM_VISION_MODEL = 'fake-vision'
  process.env.LLM_JSON_MODE = 'auto'
  process.env.TTS_PROVIDER = 'openai'
  process.env.TTS_MODEL = 'fake-tts'
  process.env.STT_MODEL = 'fake-stt'
  process.env.EMBED_MODEL = 'fake-embed'
  // Point every OpenAI-compatible service at the fake server, even when .env names real ones.
  for (const service of ['EMBED', 'STT', 'TTS']) {
    process.env[`${service}_BASE_URL`] = process.env.LLM_BASE_URL
    process.env[`${service}_API_KEY`] = 'test'
  }
  const today = new Date()
  process.env.SMOKE_TODAY_MMDD = `${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
}

/** Builds a tiny valid one-page PDF containing `text`. */
function tinyPdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 50 700 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const { extractUrls, normalizeUrl } = await import('../src/analyze/urls')
const { isBlockedAddress, safeFetch } = await import('../src/analyze/safeFetch')
const { fetchUrlEvidence } = await import('../src/analyze/url')
const db = await import('../src/db')
const { similarExamples, personaSystem } = await import('../src/ai/persona')
const { splitBubbles } = await import('../src/wa/sender')
const { parseCommand } = await import('../src/commands')
const { looksImportant } = await import('../src/capture/capture')

let passed = 0
const ok = (name: string) => {
  passed++
  console.log(`  ok  ${name}`)
}

// --- URLs ---
assert.deepEqual(extractUrls('cek ini https://forms.gle/abc123), sama www.example.com/x.'), ['https://forms.gle/abc123', 'https://www.example.com/x'])
assert.equal(normalizeUrl('https://WWW.Example.com/a/?utm_source=wa&b=2#top'), 'example.com/a?b=2')
assert.equal(normalizeUrl('https://youtu.be/xyz'), normalizeUrl('https://www.youtube.com/watch?v=xyz'))
ok('url extraction + normalization')

// --- SSRF guard ---
for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '100.64.0.1']) {
  assert.equal(isBlockedAddress(ip), true, ip)
}
for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isBlockedAddress(ip), false, ip)
await assert.rejects(safeFetch('http://127.0.0.1:9/', { maxBytes: 1000 }), /Blocked/)
await assert.rejects(safeFetch('http://localhost:9/', { maxBytes: 1000 }), /Blocked/)
ok('private addresses are blocked (literal and via DNS)')

const ev = await fetchUrlEvidence('https://example.com/')
assert.equal(ev.ok, true)
assert.match(ev.title ?? '', /Example Domain/)
ok('public page fetched and parsed')

// --- DB ---
const chat = '123@g.us'
db.saveMessage({ chat, id: 'm1', sender: 'a@s.whatsapp.net', sender_name: 'A', ts: 1000, kind: 'conversation', text: 'halo', quoted_id: null, from_me: 0 })
const base = { chat, msg_id: 'm1', sender: 'a@s.whatsapp.net', sender_name: 'A', ts: 1000, kind: 'link' as const, category: 'form', title: 'Form daftar lomba', summary: 'Form pendaftaran lomba desain', url: 'https://forms.gle/abc', url_norm: normalizeUrl('https://forms.gle/abc'), tags: '["lomba","form"]', deadline_ts: null }
const first = db.upsertItem(base)
const second = db.upsertItem({ ...base, msg_id: 'm2', summary: 'Form pendaftaran lomba desain, deadline jumat' })
assert.equal(first.duplicate, false)
assert.equal(second.duplicate, true)
assert.equal(second.item.seen_count, 2)
assert.equal(db.searchItems(chat, ['lomba']).length, 1)
assert.equal(db.searchItems(chat, ['zzz']).length, 0)
db.touchMember(chat, 'a@s.whatsapp.net', 'A', 1000)
db.setOptOut(chat, 'a@s.whatsapp.net', true)
assert.equal(db.isOptedOut(chat, 'a@s.whatsapp.net'), true)
assert.equal(db.listItems({ chat }).length, 0)
ok('items: insert, dedupe, full-text search, opt-out wipes data')

// --- Persona ---
assert.ok(personaSystem().includes('style_guide'))
const ex = similarExamples('jam berapa main nanti', 3)
assert.equal(ex.length, 3)
ok(`persona loaded, retrieval works (e.g. "${ex[0]!.reply}")`)

// --- Sender / commands / heuristics ---
assert.deepEqual(splitBubbles('ada nih\n\n1. a\n   x\n2. b\n\nyg form jgn lupa'), ['ada nih', '1. a\n   x\n2. b', 'yg form jgn lupa'])
assert.deepEqual(parseCommand('/cari link figma'), { name: 'cari', args: 'link figma' })
assert.deepEqual(parseCommand('/menu'), { name: 'help', args: '' })
assert.equal(parseCommand('/unknown'), undefined)
assert.equal(parseCommand('/sticker2'), undefined) // the command name must end at a word boundary
assert.deepEqual(parseCommand('.gmode admin'), { name: 'akses', args: 'admin' }) // kurisu alias
assert.deepEqual(parseCommand('toimg', false), { name: 'toimg', args: '' }) // shortcut command line
assert.equal(parseCommand('toimg'), undefined)
assert.deepEqual(parseCommand('.tosticker atas|bawah'), { name: 'sticker', args: 'atas|bawah' })
assert.deepEqual(parseCommand('!tomp3'), { name: 'tomp3', args: '' })
assert.deepEqual(parseCommand('/tutup'), { name: 'group', args: 'close' })
assert.deepEqual(parseCommand('.> 1 + 1'), { name: 'eval', args: '1 + 1' })
assert.deepEqual(parseCommand('.colong pack|me'), { name: 'take', args: 'pack|me' })
assert.equal(looksImportant('wkwk', undefined), false)
assert.equal(looksImportant('ini linknya https://drive.google.com/x', undefined), true)
assert.equal(looksImportant('jangan lupa besok deadline tugas jam 9 pagi ya guys', undefined), true)
ok('bubble splitting, command parsing, capture heuristics')

// --- ffmpeg frame sampling ---
const ffmpegPath = (await import('ffmpeg-static')).default as unknown as string
const run = promisify(execFile)
const video = path.join(process.env.DATA_DIR, 'test.mp4')
await run(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10', video])
const probe = await run(ffmpegPath, ['-hide_banner', '-i', video]).catch((e: { stderr: string }) => e)
assert.match(probe.stderr, /Duration: 00:00:04/)
const frame = path.join(process.env.DATA_DIR, 'f.jpg')
await run(ffmpegPath, ['-y', '-loglevel', 'error', '-ss', '1.5', '-i', video, '-frames:v', '1', '-vf', 'scale=768:-2', frame])
assert.ok(fs.statSync(frame).size > 1000)
ok('ffmpeg duration probe + frame extraction')

// --- /tomp3, /tovn, /togif on a quoted video (fake WhatsApp client) ---
{
  const clip = path.join(process.env.DATA_DIR, 'clip.webm')
  await run(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', clip])
  const { convertMedia } = await import('../src/media/actions')
  const sent: Array<{ type: string; mimetype?: string; ptt?: boolean; gifPlayback?: boolean; size: number }> = []
  const fakeClient = {
    message: {
      downloadToFile: async (_src: unknown, file: string) => fs.copyFileSync(clip, file),
      send: async (_chat: string, content: { type: string; media: string; mimetype?: string; ptt?: boolean; gifPlayback?: boolean }) => {
        sent.push({ type: content.type, mimetype: content.mimetype, ptt: content.ptt, gifPlayback: content.gifPlayback, size: fs.statSync(content.media).size })
      },
    },
  } as never
  const event = { key: { remoteJid: '123@g.us', id: 'x' } } as never
  const replyingToVideo = { extendedTextMessage: { text: '/tomp3', contextInfo: { stanzaId: 'v1', participant: 'a@s.whatsapp.net', quotedMessage: { videoMessage: { mimetype: 'video/webm' } } } } }
  for (const to of ['mp3', 'vn', 'gif'] as const) assert.ok((await convertMedia(fakeClient, event, replyingToVideo, to)).ok, to)
  assert.deepEqual(sent.map((s) => [s.type, s.mimetype, Boolean(s.ptt), Boolean(s.gifPlayback)]), [
    ['audio', 'audio/mpeg', false, false],
    ['audio', 'audio/ogg; codecs=opus', true, false],
    ['video', 'video/mp4', false, true],
  ])
  assert.ok(sent.every((s) => s.size > 1000))
  assert.equal((await convertMedia(fakeClient, event, { conversation: 'hai' }, 'mp3')).ok, false) // nothing to convert
}
ok('media converters: tomp3, tovn, togif')

// --- PDF text extraction (local, provider-independent) ---
const { pdfParts } = await import('../src/analyze/pdf')
const pdf = await pdfParts(tinyPdf('Pengumuman UTS hari Senin'), 'Shared PDF')
assert.equal(pdf[0]!.type, 'text')
assert.match((pdf[0] as { text: string }).text, /Pengumuman UTS hari Senin/)
ok('PDF text extracted locally')

// --- LLM client: text, vision parts, structured output ---
const { z } = await import('zod')
const { complete, extract, imagePart, textPart } = await import('../src/ai/llm')
const { styleExamplesFor } = await import('../src/ai/persona')

const reply = await complete({
  system: personaSystem(),
  content: `${styleExamplesFor('ada yg punya link form lomba ga')}\n\n<archive>\n#1 [link/form] Form daftar lomba\n  url: https://forms.gle/abc\n</archive>\n\n<message_to_you from="Rina">\nada yg punya link form lomba ga\n</message_to_you>`,
})
if (REAL_LLM) console.log('\n--- persona reply ---\n' + reply + '\n---------------------')
assert.ok(reply.includes('forms.gle/abc'))
ok('persona reply includes the archived URL')

const Rule = z.object({ keep: z.string(), ignore: z.string(), digest_cron: z.string().nullable() })
const rule = await extract(Rule, {
  system: "Turn an Indonesian WhatsApp group admin's archiving instruction into a structured rule. Times are local (Asia/Jakarta).",
  content: 'simpan link drive dan pengumuman, abaikan meme, rekap tiap jumat jam 5 sore',
})
if (REAL_LLM) console.log('rule:', rule)
assert.ok(rule.keep.length > 0)
ok('structured output parsed and validated')

if (!REAL_LLM) {
  const modes = seen.map((r) => r.response_format?.type).filter(Boolean)
  assert.deepEqual(modes, ['json_schema', 'json_object'])
  ok('auto JSON mode falls back from json_schema to json_object')

  // Detected mode is remembered: the next call goes straight to json_object.
  seen.length = 0
  await extract(Rule, { system: 'x', content: 'y' })
  assert.deepEqual(seen.map((r) => r.response_format?.type), ['json_object'])

  seen.length = 0
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  await complete({ system: 'x', content: [textPart('apa ini'), imagePart(png, 'image/png')] })
  const sent = seen[0]!
  assert.equal(sent.model, 'fake-vision')
  assert.equal(sent.messages[1].content[1].type, 'image_url')
  assert.match(sent.messages[1].content[1].image_url.url, /^data:image\/png;base64,/)
  assert.equal(typeof seen[0]!.max_tokens, 'number')
  ok('images sent as data-URL image_url parts to the vision model')

  // Tool loop: model calls a tool, gets the result, then answers in text.
  const { converse } = await import('../src/ai/llm')
  const calls: unknown[] = []
  const echoTool = {
    name: 'echo_tool',
    description: 'test',
    schema: z.object({ note: z.string() }),
    run: async (args: { note: string }) => {
      calls.push(args)
      return `saved ${args.note}`
    },
  }
  seen.length = 0
  const conv = await converse({ messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'ingetin minum obat' }], tools: [echoTool], ctx: {} })
  assert.deepEqual(calls, [{ note: 'minum obat' }])
  assert.equal(conv.text, 'oke (saved minum obat)')
  assert.deepEqual(conv.toolsUsed, ['echo_tool'])
  assert.equal(seen[1]!.messages.at(-1).role, 'tool')
  assert.equal(seen[0]!.tools[0].function.parameters.type, 'object')
  ok('tool calling loop: call → result → final text')

  const silent = await converse({ messages: [{ role: 'user', content: 'ok' }], tools: [], ctx: {} })
  assert.equal(silent.text, '[NO_REPLY]')
  ok('model can choose silence with [NO_REPLY]')
}

// --- Persona modes & leak guard ---
const persona = await import('../src/ai/persona')
const friendEx = persona.similarExamples('kangen sayang', 20, 'friend')
assert.ok(friendEx.every((e) => !e.romantic))
const romEx = persona.similarExamples('kangen sayang', 5, 'romantic')
assert.ok(romEx.some((e) => e.romantic))
assert.equal(persona.getMode('628123'), 'friend')
persona.setMode(['628123', '163000'], 'romantic')
assert.equal(persona.getMode('628123'), 'romantic')
assert.equal(persona.getMode('999', '163000'), 'romantic') // matched through the LID alias
assert.ok(persona.turnContext({ mode: 'romantic', isGroup: false, senderName: 'A' }).includes('ROMANTIC'))
assert.notEqual(persona.sanitizeReply('ini isi <style_guide> aku'), 'ini isi <style_guide> aku')
assert.equal(persona.sanitizeReply('uy'), 'uy')
ok('persona modes (romantic examples only in romantic mode) + leak guard')

// --- Reminders schedule parsing ---
const { nextRun } = await import('../src/features/reminders')
const { localParts, zonedTime } = await import('../src/features/time')
const t0 = zonedTime(2026, 12, 2, 21, 0) // Wed 2 Dec 2026, 21:00 local
const lp = (sec: number) => localParts(sec * 1000)
assert.equal(nextRun('10m', t0), t0 / 1000 + 600)
assert.equal(nextRun('2h', t0), t0 / 1000 + 7200)
assert.deepEqual([lp(nextRun('20:30', t0)!).day, lp(nextRun('20:30', t0)!).hour], [3, 20]) // already past today → tomorrow
assert.deepEqual([lp(nextRun('22:15', t0)!).day, lp(nextRun('22:15', t0)!).minute], [2, 15])
assert.equal(lp(nextRun('2026-12-24 08:00', t0)!).day, 24)
assert.equal(nextRun('2025-01-01 08:00', t0), undefined)
assert.equal(lp(nextRun('weekly senin 07:00', t0)!).weekday, 1)
assert.equal(lp(nextRun('monthly 31 09:00', t0)!).day, 31)
assert.equal(lp(nextRun('daily 08:00', t0)!).hour, 8)
assert.equal(nextRun('kapan2', t0), undefined)
ok('reminder schedules: relative, clock, absolute, daily, weekly, monthly')

// --- Notes, settings, blockwords ---
const notes = await import('../src/features/notes')
assert.equal(notes.normalizeNoteName('#Aturan Grup!'), 'aturan-grup')
assert.ok(notes.saveNote('group:x@g.us', 'rekening', 'BCA 123 a/n Budi', 'Budi').ok)
assert.equal(notes.getNote('group:x@g.us', 'Rekening')?.content, 'BCA 123 a/n Budi')
assert.equal(notes.listNotes('group:x@g.us', 'bca').length, 1)
assert.ok(notes.deleteNote('group:x@g.us', 'rekening'))
const { getSettings, updateSettings } = await import('../src/features/settings')
assert.equal(getSettings('y@g.us').maxWarn, 3)
updateSettings('y@g.us', { blockwords: ['judol', 'link:wa'] })
assert.deepEqual(getSettings('y@g.us').blockwords, ['judol', 'link:wa'])
const { matchBlockword } = await import('../src/features/moderation')
assert.equal(matchBlockword('main JUDOL yuk', ['judol']), 'judol')
assert.equal(matchBlockword('judolan', ['judol']), undefined)
assert.equal(matchBlockword('join chat.whatsapp.com/AbC', ['link:wa']), 'link:wa')
assert.equal(matchBlockword('cek https://x.com', ['link:wa']), undefined)
assert.equal(matchBlockword('cek https://x.com', ['link:all']), 'link:all')
const warnings = await import('../src/features/warnings')
assert.equal(warnings.addWarn('y@g.us', '628', 'spam').count, 1)
assert.equal(warnings.addWarn('y@g.us', '628', 'spam').count, 2)
warnings.resetWarns('y@g.us', '628')
assert.equal(warnings.getWarns('y@g.us', '628').count, 0)
ok('notes, group settings, blockword matching, warnings')

// --- Stickers ---
const sharpLib = (await import('sharp')).default
const webpmux = (await import('node-webpmux')).default
const sticker = await import('../src/media/sticker')
const photo = await sharpLib({ create: { width: 800, height: 400, channels: 3, background: { r: 200, g: 40, b: 40 } } }).jpeg().toBuffer()
const st = await sticker.imageToSticker(photo, { pack: 'Echi Pack', author: 'Tester', top: 'pas liat', bottom: 'tugas numpuk' })
const stMeta = await sharpLib(st).metadata()
assert.equal(stMeta.format, 'webp')
assert.deepEqual([stMeta.width, stMeta.height], [512, 512])
assert.ok(st.length < 1_000_000)
const stImg = new webpmux.Image()
await stImg.load(st)
assert.match(stImg.exif!.toString('utf8'), /"sticker-pack-name":"Echi Pack".*"sticker-pack-publisher":"Tester"/)
ok('static meme sticker: 512x512 webp with pack/author EXIF')
if (process.env.SMOKE_DUMP_DIR) await sharpLib(st).png().toFile(path.join(process.env.SMOKE_DUMP_DIR, 'meme-sticker.png'))

const clip = path.join(process.env.DATA_DIR, 'clip.mp4')
await run(ffmpegPath, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=25', '-pix_fmt', 'yuv420p', clip])
const anim = await sticker.videoToSticker(clip, { pack: 'p' })
const animMeta = await sharpLib(anim, { animated: true }).metadata()
assert.ok((animMeta.pages ?? 1) > 1, 'animated sticker has frames')
assert.ok(anim.length < 1_000_000)
ok(`animated sticker from video (${animMeta.pages} frames, ${(anim.length / 1024).toFixed(0)} KB)`)

const back = await sticker.stickerToMedia(st)
assert.equal(back.kind, 'image')
const backAnim = await sticker.stickerToMedia(anim)
assert.equal(backAnim.kind, 'video')
if (backAnim.kind === 'video') assert.ok(fs.statSync(backAnim.file).size > 1000)
ok('sticker back to png / mp4')

// --- Downloader allow-list ---
const { isMediaUrl } = await import('../src/media/downloader')
assert.equal(isMediaUrl('https://vt.tiktok.com/ZS123/'), true)
assert.equal(isMediaUrl('https://www.instagram.com/reel/abc/'), true)
assert.equal(isMediaUrl('https://youtu.be/xyz'), true)
assert.equal(isMediaUrl('https://evil-tiktok.com/x'), false)
assert.equal(isMediaUrl('http://127.0.0.1/x'), false)
assert.equal(isMediaUrl('file:///etc/passwd'), false)
ok('only allow-listed social hosts go to yt-dlp')

// --- reactions ---
const { takeReaction } = await import('../src/ai/persona')
assert.deepEqual(takeReaction('[REACT:🤣]\nwkwk apaan\nreceh 🙃'), { text: 'wkwk apaan\nreceh 🙃', emoji: '🤣' })
assert.deepEqual(takeReaction('[REACT: ❤️ ]\n[NO_REPLY]'), { text: '[NO_REPLY]', emoji: '❤️' })
assert.deepEqual(takeReaction('wkwk [REACT:lol]'), { text: 'wkwk', emoji: undefined })
assert.deepEqual(takeReaction('biasa aja 😌'), { text: 'biasa aja 😌', emoji: undefined })
ok('[REACT:<emoji>] markers become a reaction and leave the text')

// --- TTS + STT ---
const { speakableText, synthesizeVoiceNote } = await import('../src/media/tts')
assert.equal(speakableText('haii 😭\ncek https://x.com\n1. satu [NO_REPLY]'), 'haii. cek link. satu')
if (!REAL_LLM) {
  const ogg = await synthesizeVoiceNote('halo semua')
  assert.ok(ogg)
  const { probe } = await import('../src/media/bin')
  const p = await probe(ogg!)
  assert.ok(p.hasAudio && p.duration > 0.5)
  const { stdout } = await run((await import('ffprobe-static')).default.path, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', ogg!])
  assert.equal(stdout.trim(), 'opus')
  ok('TTS → OGG/Opus voice note')

  const { transcribeFile } = await import('../src/analyze/transcribe')
  assert.equal(await transcribeFile(fixtureMp3), 'halo echi apa kabar')
  ok('speech-to-text via /audio/transcriptions')
}

// --- Long-term memory ---
if (!REAL_LLM) {
  const mem = await import('../src/memory/store')
  const { extractFor } = await import('../src/memory/extract')
  const dm = '6281111@s.whatsapp.net'
  const grp = '999@g.us'
  const nowSec = Math.floor(Date.now() / 1000)
  db.saveMessage({ chat: dm, id: 'd1', sender: dm, sender_name: 'Rina', ts: nowSec - 20, kind: 'conversation', text: 'eh btw aku suka kopi susu gula aren', quoted_id: null, from_me: 0 })
  db.saveMessage({ chat: dm, id: 'd2', sender: 'me', sender_name: 'echi', ts: nowSec - 15, kind: 'conversation', text: 'wih sama', quoted_id: null, from_me: 1 })
  db.saveMessage({ chat: dm, id: 'd3', sender: dm, sender_name: 'Rina', ts: nowSec - 10, kind: 'conversation', text: 'hari ini aku ultah loh', quoted_id: null, from_me: 0 })
  assert.equal(await extractFor(dm, '6281111', 'Rina'), 2)
  assert.equal(mem.getCursor(dm, '6281111'), nowSec - 10)
  assert.equal(await extractFor(dm, '6281111', 'Rina'), 0) // nothing new after the cursor
  ok('automatic extraction from a private chat (cursor advances, no duplicates)')

  const inDm = await mem.recall({ subject: '6281111', chat: dm, isGroup: false, query: 'mau pesen kopi apa ya' })
  assert.equal(inDm[0]?.fact, 'suka kopi susu gula aren')
  assert.ok(inDm.some((m) => m.fact === 'ulang tahun hari ini'))
  assert.equal(mem.datedSoon('6281111', dm, false, 3).length, 1)
  const vecRows = (db.db.prepare('SELECT COUNT(*) AS n FROM memories_vec').get() as { n: number }).n
  assert.equal(vecRows, 2)
  ok('recall: semantic + keyword + important + upcoming dates (vectors stored)')

  // Learned in private -> not visible in a group; learned in a group -> visible there and in private.
  assert.equal((await mem.recall({ subject: '6281111', chat: grp, isGroup: true, query: 'kopi' })).length, 0)
  await mem.addMemories([{ subject: '6281111', subjectName: 'Rina', chat: grp, fact: 'jadi bendahara kelas', category: 'identity', importance: 4 }])
  assert.deepEqual((await mem.recall({ subject: '6281111', chat: grp, isGroup: true, query: 'bendahara' })).map((m) => m.fact), ['jadi bendahara kelas'])
  assert.ok((await mem.recall({ subject: '6281111', chat: dm, isGroup: false, query: 'bendahara' })).some((m) => m.fact === 'jadi bendahara kelas'))
  ok('privacy: private-chat facts never surface in groups')

  assert.equal(mem.forgetPerson('6281111', grp), 1)
  assert.equal(mem.countMemories('6281111'), 2)
  assert.equal(mem.forgetPerson('6281111'), 2)
  assert.equal((db.db.prepare('SELECT COUNT(*) AS n FROM memories_vec').get() as { n: number }).n, 0)
  ok('forget: per chat and everything, vectors removed too')

  // Archive: semantic search finds an item by meaning-adjacent words.
  const { indexItems, searchArchive } = await import('../src/memory/archive')
  const fig = db.upsertItem({ chat: grp, msg_id: 'g1', sender: 'x', sender_name: 'Andi', ts: nowSec, kind: 'link', category: 'desain', title: 'File Figma poster acara', summary: 'desain poster untuk acara bazar', url: 'https://figma.com/file/abc', url_norm: 'figma.com/file/abc', tags: '["desain","poster"]', deadline_ts: null }).item
  db.upsertItem({ chat: grp, msg_id: 'g2', sender: 'x', sender_name: 'Andi', ts: nowSec, kind: 'link', category: 'form', title: 'Form iuran', summary: 'bayar iuran kas', url: 'https://forms.gle/kas', url_norm: 'forms.gle/kas', tags: '["iuran"]', deadline_ts: null })
  await indexItems([fig])
  const found = await searchArchive(grp, 'mana file poster bazar kemarin', 3)
  assert.equal(found[0]?.id, fig.id)
  ok('archive search: semantic + keyword merge')

  // Unrelated queries must not drag archive items along (relevance cutoff).
  const junk = await searchArchive(grp, 'zzzqqq xyzzy', 3)
  assert.equal(junk.length, 0)
  ok('archive search: no unrelated results')

  // Privacy: updating a group-learned fact from a DM must not put the DM wording into the group.
  const [gFact] = await mem.addMemories([{ subject: '6282222', subjectName: 'Budi', chat: grp, fact: 'kerja di jakarta', category: 'identity', importance: 3 }])
  await mem.updateMemory(gFact!.id, { fact: 'resign, pindah ke bandung' }, dm)
  assert.equal(mem.getMemory(gFact!.id)!.fact, 'kerja di jakarta')
  assert.deepEqual((await mem.recall({ subject: '6282222', chat: grp, isGroup: true, query: 'kerja' })).map((m) => m.fact), ['kerja di jakarta'])
  assert.ok((await mem.recall({ subject: '6282222', chat: dm, isGroup: false, query: 'bandung' })).some((m) => m.fact === 'resign, pindah ke bandung'))
  ok('privacy: a DM update of a group fact stays in the DM')

  // Forget: unread messages are skipped so the background worker cannot re-learn them.
  db.saveMessage({ chat: dm, id: 'd9', sender: dm, sender_name: 'Rina', ts: nowSec - 5, kind: 'conversation', text: 'eh btw aku suka kopi susu gula aren', quoted_id: null, from_me: 0 })
  mem.forgetPerson('6281111')
  assert.equal(await extractFor(dm, '6281111', 'Rina'), 0)
  assert.equal(mem.countMemories('6281111'), 0)
  ok('forget: worker does not re-learn forgotten facts')

  // Recurring reminders after downtime: fire once, then the next slot is in the future.
  const rem = await import('../src/features/reminders')
  const made = rem.createReminder({ chat: dm, owner: '6281111', ownerJid: dm, ownerName: 'Rina', schedule: 'daily 08:00', message: 'minum air', rewrite: false })
  assert.ok(made.ok)
  if (made.ok) {
    db.db.prepare('UPDATE user_reminders SET next_ts = ? WHERE id = ?').run(nowSec - 3 * 86400, made.reminder.id)
    rem.advanceReminder(rem.getReminder(made.reminder.id)!)
    assert.ok(rem.getReminder(made.reminder.id)!.next_ts > nowSec)
  }
  ok('reminders: no burst of missed daily reminders after downtime')

  // Pause / resume (kurisu's reminder pause).
  if (made.ok) {
    assert.equal(rem.pauseReminder(made.reminder.id, '6281111'), true)
    assert.equal(rem.dueUserReminders(nowSec + 10 * 86400).some((r) => r.id === made.reminder.id), false)
    assert.equal(rem.listReminders('6281111').find((r) => r.id === made.reminder.id)?.status, 'paused')
    const resumed = rem.resumeReminder(made.reminder.id, '6281111')
    assert.ok(resumed.ok && resumed.nextTs > nowSec)
    assert.equal(rem.resumeReminder(made.reminder.id, '6281111').ok, false) // already active
  }
  ok('reminders: pause and resume')

  // Owner settings: prefixes, extra owners, self mode, shortcuts.
  const state = await import('../src/features/botstate')
  const { isOwner } = await import('../src/wa/groups')
  state.setPrefixes(['#'])
  assert.deepEqual(parseCommand('#ping'), { name: 'ping', args: '' })
  assert.equal(parseCommand('/ping'), undefined)
  state.setPrefixes(state.DEFAULT_PREFIXES)
  assert.deepEqual(parseCommand('/ping'), { name: 'ping', args: '' })
  assert.equal(isOwner('6289999999999@s.whatsapp.net'), false)
  assert.equal(state.addOwner({ ids: ['6289999999999', '123456789012345'], name: 'Owner2', addedBy: 'test', addedTs: nowSec }), true)
  assert.equal(isOwner('123456789012345@lid'), true) // matched by LID too
  assert.equal(state.addOwner({ ids: ['6289999999999'], name: 'dup', addedBy: 'test', addedTs: nowSec }), false)
  assert.equal(state.removeOwner('1')?.name, 'Owner2')
  assert.equal(isOwner('6289999999999@s.whatsapp.net'), false)
  state.setBotMode('self')
  assert.equal(state.botMode(), 'self')
  state.setBotMode('public')
  state.saveShortcuts({ stickers: { abc: 'toimg' }, emojis: { '🖼️': 'toimg' } })
  assert.equal(state.shortcuts().emojis['🖼️'], 'toimg')
  ok('owner settings: prefixes, extra owners, mode, shortcuts')

  // Admin corrections of warnings.
  const warns = await import('../src/features/warnings')
  warns.setWarns(grp, '6282222', 2)
  assert.equal(warns.getWarns(grp, '6282222').count, 2)
  warns.setWarns(grp, '6282222', 0)
  assert.equal(warns.getWarns(grp, '6282222').count, 0)
  ok('member set warnings')
}

// --- media-utils processor loads with the bundled binaries ---
const { createMediaProcessor } = await import('@zapo-js/media-utils')
const { FFMPEG, FFPROBE } = await import('../src/media/bin')
assert.ok(createMediaProcessor({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE }))
ok('zapo media processor created')

console.log(`\n${passed} checks passed`)
fake.close()
db.db.close()
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true })
