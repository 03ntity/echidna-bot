import { z } from 'zod'
import type { Proto, WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { describeError, extract } from './ai/llm'
import { getMode, setMode } from './ai/persona'
import { respond } from './chat/responder'
import { itemsAsList, localTime } from './chat/format'
import { buildDigest, scheduleDigest } from './digest'
import { db, getItem, getRule, listItems, listMembers, saveRule, setOptOut, topMembers, type ItemKind } from './db'
import { kick, resolveTarget, unwarn, warn } from './features/moderation'
import { deleteNote, getNote, groupScope, listNotes, personalScope, saveNote } from './features/notes'
import { cancelReminder, createReminder, listReminders } from './features/reminders'
import { getSettings, updateSettings } from './features/settings'
import { isGroupAdmin, isOwner, memberIds } from './wa/groups'
import { downloadAndSend, makeSticker, retagSticker, stickerToImage } from './media/actions'
import { isMediaUrl } from './media/downloader'
import { sendVoiceNote } from './media/send'
import { extractUrls } from './analyze/urls'
import { forgetPerson } from './memory/store'
import { quotedRef, userPart } from './wa/message'
import { sendHuman } from './wa/sender'

/**
 * Slash commands (also accepted with "." or "!"). Everything here is also
 * reachable by talking to the bot; commands are the predictable shortcut.
 */

export interface CommandContext {
  client: WaClient
  event: WaIncomingMessageEvent
  message: Proto.IMessage | undefined
  chat: string
  isGroup: boolean
  sender: string
  senderName: string
  /** Canonical person id of the sender (phone number when known). */
  person: string
  args: string
}

interface Command {
  run: (ctx: CommandContext) => Promise<void>
  groupOnly?: boolean
  adminOnly?: boolean
  ownerOnly?: boolean
}

const HOUR = 3600
const DAY = 24 * HOUR

function reply(ctx: CommandContext, text: string, mentions?: string[]): Promise<void> {
  return sendHuman(ctx.client, ctx.chat, text, { quote: ctx.event, mentions })
}

/** "3 hari", "2 jam", "minggu" -> seconds. */
function parsePeriod(text: string, fallback: number): number {
  const m = /(\d+)\s*(jam|hari|minggu|bulan)/i.exec(text)
  const unit = (u: string) => ({ jam: HOUR, hari: DAY, minggu: 7 * DAY, bulan: 30 * DAY })[u.toLowerCase()] ?? DAY
  if (m) return Number(m[1]) * unit(m[2]!)
  if (/hari ini|today/i.test(text)) return DAY
  if (/minggu|week/i.test(text)) return 7 * DAY
  if (/bulan|month/i.test(text)) return 30 * DAY
  return fallback
}

const onOff = (arg: string): boolean | undefined => (/^(on|aktif|nyala|1|ya)$/i.test(arg) ? true : /^(off|mati|nonaktif|0|ga)$/i.test(arg) ? false : undefined)

const HELP = `ngobrol aja langsung, di grup mention atau reply aku
aku bisa ingetin, nyatet, nyari link lama, liat gambar/video/vn

ngobrol & pribadi
/ingat <kapan> | <apa> — bikin pengingat (10m, 20:30, daily 08:00)
/ingat — liat pengingatmu, /ingat batal <id>
/note [nama] [isi] — catatan pribadi
/analisis — reply ke gambar/video/link/file

media
/s [atas|bawah] — jadiin stiker (gambar/video/link), bisa teks meme
/toimg — stiker jadi gambar · /take <pack>|<author>
/dl <link> [mp3] — download tiktok/ig/yt/x/fb
/vn <teks> — aku ngomong pake voice note

arsip grup
/cari <apa> · /link · /file · /penting
/rekap [3 hari] · /lewat · /siapa <topik>
/gnote [nama] [isi] — catatan grup
/board — member paling aktif

admin grup
/kick · /warn · /unwarn — reply/mention orangnya
/welcome on|off [teks] · /goodbye on|off [teks]
/blockword add|del|list <kata|link:all|link:wa>
/akses all|admin · /maxwarn <n> · /arsip on|off
/aturan [isi] — atur apa yg diarsip & jadwal rekap
/hapus <id> — hapus item arsip

/optout · /optin — berhenti/lanjut diarsip`

const RuleSchema = z.object({
  keep: z.string().describe('What to archive, in Indonesian, one sentence.'),
  ignore: z.string().describe('What to skip, in Indonesian, or empty string.'),
  digest_cron: z
    .string()
    .nullable()
    .describe('5-field cron expression (minute hour day-of-month month day-of-week) in local time for the recap schedule, or null if not mentioned.'),
})

async function answer(ctx: CommandContext, text: string, instruction: string): Promise<void> {
  const out = await respond({ client: ctx.client, event: ctx.event, message: ctx.message, text, isGroup: ctx.isGroup, sender: ctx.sender, senderName: ctx.senderName, instruction })
  if (out === '') return // chose silence or only reacted
  await reply(ctx, out ?? 'duh lagi error/rame nih, coba lagi bentar ya 😭')
}

/** Shared handler for /note (personal) and /gnote (group). */
async function noteCommand(ctx: CommandContext, scope: string, canWrite: boolean): Promise<void> {
  const [first = '', ...rest] = ctx.args.split(/\s+/)
  if (!first) {
    const notes = listNotes(scope)
    return reply(ctx, notes.length ? `catatan yg ada\n\n${notes.map((n, i) => `${i + 1}. ${n.name}`).join('\n')}` : 'belum ada catatan')
  }
  if (/^(hapus|del|delete)$/i.test(first)) {
    if (!canWrite) return reply(ctx, 'yg bisa hapus cuma admin')
    return reply(ctx, deleteNote(scope, rest[0] ?? '') ? 'oke udh kuhapus' : 'ga nemu catatannya')
  }
  const quotedText = quotedRef(ctx.message)?.message
  const content = rest.join(' ') || quotedText?.conversation || quotedText?.extendedTextMessage?.text || ''
  if (!content) {
    const note = getNote(scope, first)
    return reply(ctx, note ? note.content : `ga ada catatan "${first}"`)
  }
  if (!canWrite) return reply(ctx, 'yg bisa nulis catatan grup cuma admin')
  const res = saveNote(scope, first, content, ctx.senderName)
  await reply(ctx, res.ok ? `sip kucatet di "${res.note.name}"` : 'gagal nyimpen catatannya')
}

const commands: Record<string, Command> = {
  help: { run: (ctx) => reply(ctx, HELP) },

  // ---------- personal ----------

  ingat: {
    async run(ctx) {
      const owner = ctx.person
      if (!ctx.args) {
        const list = listReminders(owner)
        return reply(ctx, list.length ? `pengingatmu\n\n${list.map((r) => `#${r.id} ${localTime(r.next_ts)} — ${r.message}`).join('\n')}` : 'kamu ga punya pengingat aktif')
      }
      const cancel = /^(batal|hapus|cancel)\s+#?(\d+)/i.exec(ctx.args)
      if (cancel) return reply(ctx, cancelReminder(Number(cancel[2]), owner) ? 'oke dibatalin' : 'ga nemu pengingat itu')
      const [schedule, message] = ctx.args.split('|').map((s) => s.trim())
      if (!schedule || !message) return reply(ctx, 'formatnya: /ingat 20:30 | minum obat\natau ngomong aja "ingetin aku besok jam 7 ..."')
      const res = createReminder({ chat: ctx.chat, owner, ownerJid: ctx.sender, ownerName: ctx.senderName, schedule, message, rewrite: true })
      await reply(ctx, res.ok ? `oke nanti kuingetin ${localTime(res.reminder.next_ts)}` : 'jadwalnya ga kebaca, contoh: 10m, 2h, 20:30, 2026-12-24 08:00, daily 08:00')
    },
  },

  note: { run: (ctx) => noteCommand(ctx, personalScope(ctx.person), true) },

  analisis: {
    async run(ctx) {
      const hasTarget = quotedRef(ctx.message) || /https?:\/\//.test(ctx.args) || ctx.message?.imageMessage || ctx.message?.videoMessage || ctx.message?.documentMessage
      if (!hasTarget) return reply(ctx, 'reply ke gambar/video/link/file yg mau dianalisis terus tulis /analisis')
      await answer(
        ctx,
        ctx.args || 'analisis ini',
        `Analyze the attached / quoted content${ctx.args ? ` focusing on: "${ctx.args}"` : ''}. Say what it is, the key points, and anything actionable (dates, costs, requirements). Flag anything suspicious (phishing, scam, fake promo). Report mode, concise.`,
      )
    },
  },

  persona: {
    async run(ctx) {
      const senderAlt = ctx.event.key.participantAlt ?? ctx.event.key.remoteJidAlt
      const want = /pacar|romantic|romantis|ayang/i.test(ctx.args) ? 'romantic' : /teman|friend|biasa/i.test(ctx.args) ? 'friend' : undefined
      if (!want) {
        const mine = getMode(ctx.person, userPart(ctx.sender), userPart(senderAlt))
        return reply(ctx, `mode kamu: ${mine === 'romantic' ? 'pacar' : 'teman'}\n(owner: /persona pacar buat diri sendiri, /persona @orang pacar|teman buat orang lain)`)
      }
      if (!isOwner(ctx.sender, senderAlt)) return reply(ctx, 'cuma owner yg bisa ganti ini')
      // No mention/reply/number: the owner is setting their own mode.
      const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
      const ids = target
        ? [userPart(target), ...(ctx.isGroup ? await memberIds(ctx.client, ctx.chat, target) : [])]
        : [ctx.person, userPart(ctx.sender), userPart(senderAlt)]
      setMode(ids, want)
      await reply(ctx, want === 'romantic' ? (target ? 'oke 🥺' : 'iyaa sayangg 🥺') : 'oke, jadi temen biasa ya')
    },
  },

  // ---------- media ----------

  sticker: {
    async run(ctx) {
      const [top, bottom] = ctx.args.replace(/https?:\/\/\S+/g, '').split('|').map((t) => t.trim() || undefined)
      const res = await makeSticker(ctx.client, ctx.event, ctx.message, ctx.args, { top, bottom })
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  toimg: {
    async run(ctx) {
      const res = await stickerToImage(ctx.client, ctx.event, ctx.message)
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  take: {
    async run(ctx) {
      const [pack = '', author = ''] = ctx.args.split('|').map((t) => t.trim())
      if (!pack) return reply(ctx, 'formatnya: reply stiker terus /take nama pack | author')
      const res = await retagSticker(ctx.client, ctx.event, ctx.message, pack, author)
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  download: {
    async run(ctx) {
      const url = [...extractUrls(ctx.args), ...extractUrls(quotedRef(ctx.message)?.message?.conversation ?? quotedRef(ctx.message)?.message?.extendedTextMessage?.text ?? '')][0]
      if (!url || !isMediaUrl(url)) return reply(ctx, 'kirim linknya, contoh: /dl https://vt.tiktok.com/xxx\ntambah mp3 kalo mau audionya aja')
      await ctx.client.presence.sendChatstate(ctx.chat, { state: 'composing' }).catch(() => undefined)
      const res = await downloadAndSend(ctx.client, ctx.event, url, /\b(mp3|audio|lagu)\b/i.test(ctx.args))
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  vn: {
    async run(ctx) {
      const text = ctx.args || quotedRef(ctx.message)?.message?.conversation || quotedRef(ctx.message)?.message?.extendedTextMessage?.text || ''
      if (!text) return reply(ctx, 'mau aku ngomong apa? /vn halo semua')
      const sent = await sendVoiceNote(ctx.client, ctx.chat, text, ctx.event)
      if (!sent) await reply(ctx, 'suaraku lagi ga bisa keluar 😭 (TTS belum diatur)')
    },
  },

  // ---------- archive ----------

  cari: {
    groupOnly: true,
    async run(ctx) {
      if (!ctx.args) return reply(ctx, 'cari apa? contoh: /cari link form lomba')
      await answer(ctx, ctx.args, `The member is searching the archive for: "${ctx.args}". Use search_archive, then return the best matching items with their URLs (max 5). If nothing matches, say so.`)
    },
  },

  link: {
    groupOnly: true,
    async run(ctx) {
      const since = /minggu|hari|bulan|jam/.test(ctx.args) ? Math.floor(Date.now() / 1000) - parsePeriod(ctx.args, 7 * DAY) : undefined
      const category = ctx.args.match(/kategori:?\s*(\w+)/i)?.[1]?.toLowerCase()
      const items = listItems({ chat: ctx.chat, kinds: ['link'], sinceTs: since, category, limit: 10 }).filter((i) => i.url)
      if (!items.length) return reply(ctx, 'belum ada link yg kesimpen nih')
      await reply(ctx, `ada ${items.length} nih\n\n${itemsAsList(items)}`)
    },
  },

  file: {
    groupOnly: true,
    async run(ctx) {
      const items = listItems({ chat: ctx.chat, kinds: ['file', 'media'], limit: 10 })
      if (!items.length) return reply(ctx, 'belum ada file yg kesimpen')
      await reply(ctx, `file terbaru\n\n${items.map((i, n) => `${n + 1}. ${i.title} — ${i.sender_name ?? '?'}, ${localTime(i.ts)}`).join('\n')}`)
    },
  },

  penting: {
    groupOnly: true,
    async run(ctx) {
      const now = Math.floor(Date.now() / 1000)
      const kinds: ItemKind[] = ['announcement', 'decision', 'event', 'task']
      const items = listItems({ chat: ctx.chat, activeOnly: true, limit: 40 })
        .filter((i) => (i.deadline_ts && i.deadline_ts > now) || (kinds.includes(i.kind) && i.ts > now - 14 * DAY))
        .sort((a, b) => (a.deadline_ts ?? Infinity) - (b.deadline_ts ?? Infinity))
        .slice(0, 10)
      if (!items.length) return reply(ctx, 'aman, ga ada deadline/pengumuman aktif')
      await reply(ctx, `yg masih aktif\n\n${itemsAsList(items)}`)
    },
  },

  rekap: {
    groupOnly: true,
    async run(ctx) {
      const since = Math.floor(Date.now() / 1000) - parsePeriod(ctx.args, DAY)
      try {
        const text = await buildDigest(ctx.chat, since, ctx.args || 'rekap')
        await reply(ctx, text ?? 'sepi bgt, ga ada yg penting')
      } catch (err) {
        describeError(err)
        await reply(ctx, 'duh gagal bikin rekapnya, coba lagi bentar ya')
      }
    },
  },

  lewat: {
    groupOnly: true,
    async run(ctx) {
      const row = db.prepare(`SELECT MAX(ts) AS ts FROM messages WHERE chat = ? AND person = ? AND id != ?`).get(ctx.chat, ctx.person, ctx.event.key.id) as { ts: number | null }
      const since = row.ts ?? Math.floor(Date.now() / 1000) - 3 * DAY
      try {
        const text = await buildDigest(ctx.chat, since, 'apa yg aku lewatin')
        await reply(ctx, text ?? 'ga ada yg kelewat kok')
      } catch (err) {
        describeError(err)
        await reply(ctx, 'duh gagal bikin rekapnya, coba lagi bentar ya')
      }
    },
  },

  siapa: {
    groupOnly: true,
    async run(ctx) {
      if (!ctx.args) return reply(ctx, 'soal apa? contoh: /siapa desain')
      const members = listMembers(ctx.chat)
        .slice(0, 40)
        .map((m) => `${m.name ?? m.jid}: shared ${m.shares} items, topics ${m.topics}`)
        .join('\n')
      await answer(ctx, ctx.args, `Who in this group usually shares or knows about "${ctx.args}"? Use the member stats and the archive.\n<members>\n${members}\n</members>`)
    },
  },

  gnote: {
    groupOnly: true,
    async run(ctx) {
      const admin = await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.event.key.participantAlt)
      await noteCommand(ctx, groupScope(ctx.chat), admin)
    },
  },

  board: {
    groupOnly: true,
    async run(ctx) {
      const top = topMembers(ctx.chat, 10).filter((m) => m.score > 0)
      if (!top.length) return reply(ctx, 'belum ada data keaktifan')
      await reply(ctx, `paling aktif\n\n${top.map((m, i) => `${i + 1}. ${m.name ?? userPart(m.jid)} — ${m.score}`).join('\n')}`)
    },
  },

  hapus: {
    groupOnly: true,
    async run(ctx) {
      const id = Number(ctx.args.replace(/\D/g, ''))
      const item = id ? getItem(id) : undefined
      if (!item || item.chat !== ctx.chat) return reply(ctx, 'item nomor brp? liat nomornya dari /cari')
      if (!(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.event.key.participantAlt)) && item.sender !== ctx.sender) {
        return reply(ctx, 'cuma admin atau yg share yg bisa hapus')
      }
      db.prepare(`DELETE FROM items WHERE id = ?`).run(id)
      await reply(ctx, `oke "${item.title}" udh dihapus`)
    },
  },

  optout: {
    groupOnly: true,
    async run(ctx) {
      setOptOut(ctx.chat, ctx.sender, true)
      forgetPerson(ctx.person, ctx.chat)
      await reply(ctx, 'oke, pesanmu ga bakal aku simpen lagi, yg lama sama yg aku inget dari grup ini juga udh kuhapus')
    },
  },

  optin: {
    groupOnly: true,
    async run(ctx) {
      setOptOut(ctx.chat, ctx.sender, false)
      await reply(ctx, 'sip, aku arsipin lagi ya')
    },
  },

  // ---------- admin ----------

  aturan: {
    groupOnly: true,
    async run(ctx) {
      if (!ctx.args) {
        const rule = getRule(ctx.chat)
        return reply(ctx, rule ? `aturan arsip grup ini\n\nsimpen: ${rule.keep}\nabaikan: ${rule.ignore || '-'}\nrekap: ${rule.digest_cron ?? 'minggu 19:00'}` : 'belum ada aturan, aku simpen semua yg keliatan penting\nrekap tiap minggu jam 7 malem')
      }
      if (!(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.event.key.participantAlt))) return reply(ctx, 'yg bisa ubah aturan cuma admin grup ya')
      try {
        const parsed = await extract(RuleSchema, {
          system: "Turn an Indonesian WhatsApp group admin's archiving instruction into a structured rule. Times are local.",
          content: ctx.args,
          maxTokens: 1000,
        })
        saveRule({ chat: ctx.chat, keep: parsed.keep, ignore: parsed.ignore, digest_cron: parsed.digest_cron, raw: ctx.args, updated_by: ctx.sender, updated_ts: Math.floor(Date.now() / 1000) })
        scheduleDigest(ctx.client, ctx.chat, parsed.digest_cron)
        await reply(ctx, `oke siap\n\nsimpen: ${parsed.keep}\nabaikan: ${parsed.ignore || '-'}${parsed.digest_cron ? `\nrekap: ${parsed.digest_cron}` : ''}`)
      } catch (err) {
        describeError(err)
        await reply(ctx, 'duh gagal nyimpen aturannya, coba lagi')
      }
    },
  },

  kick: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
      if (!target) return reply(ctx, 'siapa? reply atau mention orangnya')
      const res = await kick(ctx.client, ctx.chat, { jid: ctx.sender, alt: ctx.event.key.participantAlt }, target)
      await reply(ctx, res.ok ? 'done 👋' : `ga bisa: ${res.reason}`)
    },
  },

  warn: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
      if (!target) return reply(ctx, 'siapa? reply atau mention orangnya')
      const reason = ctx.args.replace(/@\d+|\d{8,}/g, '').trim()
      const res = await warn(ctx.client, ctx.chat, { jid: ctx.sender, alt: ctx.event.key.participantAlt }, target, reason)
      await reply(ctx, res.ok ? `@${userPart(target)} kena ${res.text}` : `ga bisa: ${res.reason}`, [target])
    },
  },

  unwarn: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
      if (!target) return reply(ctx, 'siapa? reply atau mention orangnya')
      const res = await unwarn(ctx.client, ctx.chat, { jid: ctx.sender, alt: ctx.event.key.participantAlt }, target)
      await reply(ctx, res.ok ? `oke, ${res.text}` : `ga bisa: ${res.reason}`)
    },
  },

  welcome: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const [flag = '', ...rest] = ctx.args.split(/\s+/)
      const on = onOff(flag)
      if (on === undefined) return reply(ctx, `welcome: ${getSettings(ctx.chat).welcome ? 'on' : 'off'}\n/welcome on [teks pakai {user} {group}]`)
      updateSettings(ctx.chat, { welcome: on, ...(rest.length ? { welcomeText: rest.join(' ') } : {}) })
      await reply(ctx, on ? 'oke nanti kusambut yg baru masuk' : 'oke welcome dimatiin')
    },
  },

  goodbye: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const [flag = '', ...rest] = ctx.args.split(/\s+/)
      const on = onOff(flag)
      if (on === undefined) return reply(ctx, `goodbye: ${getSettings(ctx.chat).goodbye ? 'on' : 'off'}\n/goodbye on [teks pakai {user} {group}]`)
      updateSettings(ctx.chat, { goodbye: on, ...(rest.length ? { goodbyeText: rest.join(' ') } : {}) })
      await reply(ctx, on ? 'oke' : 'oke goodbye dimatiin')
    },
  },

  blockword: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const [action = 'list', ...rest] = ctx.args.split(/\s+/)
      const words = getSettings(ctx.chat).blockwords
      const pattern = rest.join(' ').toLowerCase().trim()
      if (/^(add|tambah)$/i.test(action) && pattern) {
        updateSettings(ctx.chat, { blockwords: [...new Set([...words, pattern])] })
        return reply(ctx, `oke "${pattern}" diblok\n(aku harus admin biar bisa hapus pesannya)`)
      }
      if (/^(del|hapus|remove)$/i.test(action) && pattern) {
        updateSettings(ctx.chat, { blockwords: words.filter((w) => w !== pattern) })
        return reply(ctx, 'oke dilepas')
      }
      await reply(ctx, words.length ? `yg diblok\n\n${words.map((w, i) => `${i + 1}. ${w}`).join('\n')}` : 'belum ada yg diblok\n/blockword add <kata|link:all|link:wa>')
    },
  },

  akses: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const mode = /admin/i.test(ctx.args) ? 'admin' : /all|semua/i.test(ctx.args) ? 'all' : undefined
      if (!mode) return reply(ctx, `akses sekarang: ${getSettings(ctx.chat).access === 'admin' ? 'admin aja' : 'semua'}\n/akses all|admin`)
      updateSettings(ctx.chat, { access: mode })
      await reply(ctx, mode === 'admin' ? 'oke sekarang cuma admin yg bisa pake aku' : 'oke semua bisa pake aku')
    },
  },

  maxwarn: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const n = ctx.args.trim() ? Number(ctx.args) : NaN
      if (!Number.isInteger(n) || n < 0 || n > 20) return reply(ctx, `max warn sekarang ${getSettings(ctx.chat).maxWarn}\n/maxwarn <0-20> (0 = ga auto kick)`)
      updateSettings(ctx.chat, { maxWarn: n })
      await reply(ctx, n ? `oke ${n}x warn langsung kick` : 'oke ga ada auto kick')
    },
  },

  arsip: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const on = onOff(ctx.args)
      if (on === undefined) return reply(ctx, `arsip: ${getSettings(ctx.chat).archive ? 'on' : 'off'}\n/arsip on|off`)
      updateSettings(ctx.chat, { archive: on })
      await reply(ctx, on ? 'oke aku arsipin lagi' : 'oke ga kuarsipin lagi')
    },
  },
}

const ALIASES: Record<string, string> = {
  bantuan: 'help', menu: 'help', search: 'cari', links: 'link', files: 'file', rangkum: 'rekap', summary: 'rekap', digest: 'rekap',
  ringkas: 'rekap', analisa: 'analisis', analyze: 'analisis', rule: 'aturan', delete: 'hapus', reminder: 'ingat', ingetin: 'ingat',
  catat: 'note', notes: 'note', s: 'sticker', stiker: 'sticker', stk: 'sticker', dl: 'download', unduh: 'download',
  tts: 'vn', say: 'vn', ngomong: 'vn', toimage: 'toimg', leaderboard: 'board', top: 'board', access: 'akses', bw: 'blockword',
}

export function parseCommand(text: string): { name: string; args: string } | undefined {
  const m = /^[/!.]([a-z]+)\b\s*([\s\S]*)$/i.exec(text.trim())
  if (!m) return undefined
  const name = m[1]!.toLowerCase()
  const resolved = commands[name] ? name : ALIASES[name]
  return resolved ? { name: resolved, args: m[2]!.trim() } : undefined
}

export async function runCommand(name: string, ctx: CommandContext): Promise<void> {
  const cmd = commands[name]!
  if (cmd.groupOnly && !ctx.isGroup) return reply(ctx, 'itu cuma bisa di grup')
  const alt = ctx.event.key.participantAlt ?? ctx.event.key.remoteJidAlt
  if (cmd.ownerOnly && !isOwner(ctx.sender, alt)) return reply(ctx, 'itu khusus owner')
  if (cmd.adminOnly && !(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, alt))) return reply(ctx, 'itu khusus admin grup')
  await cmd.run(ctx)
}

export const commandNames = Object.keys(commands)
