import { exec } from 'node:child_process'
import os from 'node:os'
import { inspect } from 'node:util'
import { z } from 'zod'
import type { Proto, WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { describeError, extract } from './ai/llm'
import { getMode, setMode } from './ai/persona'
import { respond } from './chat/responder'
import { itemsAsList, localTime } from './chat/format'
import { config } from './config'
import { buildDigest, scheduleDigest } from './digest'
import { db, getItem, getRule, listItems, listMembers, saveRule, setOptOut, topMembers, type ItemKind, type Member } from './db'
import { addOwner, botMode, DEFAULT_PREFIXES, extraOwners, prefixes, removeOwner, saveShortcuts, setBotMode, setPrefixes, shortcuts } from './features/botstate'
import { kick, resolveTarget, unwarn, warn } from './features/moderation'
import { deleteNote, getNote, groupScope, listNotes, personalScope, saveNote } from './features/notes'
import { cancelReminder, createReminder, listReminders, pauseReminder, resumeReminder } from './features/reminders'
import { getSettings, updateSettings } from './features/settings'
import { getWarns, setWarns } from './features/warnings'
import { log } from './logger'
import { selfIds } from './wa/client'
import { groupMeta, invalidateGroup, isBotAdmin, isGroupAdmin, isOwner, memberIds, personOf } from './wa/groups'
import { convertMedia, downloadAndSend, makeSticker, retagSticker, stickerToImage } from './media/actions'
import { isMediaUrl } from './media/downloader'
import { sendVoiceNote } from './media/send'
import { extractUrls } from './analyze/urls'
import { forgetPerson } from './memory/store'
import { quotedRef, unwrap, userPart } from './wa/message'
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

/** `{p}` is replaced with the bot's first command prefix. */
const HELP = `ngobrol aja langsung, di grup mention atau reply aku
aku bisa ingetin, nyatet, nyari link lama, liat gambar/video/vn

ngobrol & pribadi
{p}ingat <kapan> | <apa> — bikin pengingat (10m, 20:30, daily 08:00)
{p}ingat — liat pengingatmu · {p}ingat batal|jeda|lanjut <id>
{p}note [list|add|get|del] [nama] [isi] — catatan pribadi
{p}analisis — reply ke gambar/video/link/file
{p}ping — cek aku masih idup

media
{p}s / {p}tosticker [atas|bawah] — jadiin stiker (gambar/video/link), bisa teks meme
{p}toimg — stiker jadi gambar/video · {p}take <pack>|<author>
{p}tomp3 · {p}tovn · {p}togif — reply audio/video buat diubah
{p}dl <link> [mp3] — download tiktok/ig/yt/x/fb
{p}vn <teks> — aku ngomong pake voice note
{p}del — reply pesanku buat kuhapus

arsip grup
{p}cari <apa> · {p}link · {p}file · {p}penting
{p}rekap [3 hari|100] · {p}lewat · {p}siapa <topik>
{p}gnote [nama] [isi] — catatan grup
{p}board — member paling aktif · {p}member [@orang]

admin grup
{p}kick · {p}warn · {p}unwarn — reply/mention orangnya
{p}promote · {p}demote — jadiin/copot admin
{p}hidetag <teks> · {p}tagall [teks] — mention semua member
{p}group open|close|lock|unlock · {p}buka · {p}tutup
{p}linkgc · {p}revoke — link grup / reset link
{p}setname <nama> · {p}setdesc <teks>
{p}del — reply pesan orang buat dihapus
{p}member set <score|warnings|name> <nilai> — ubah data member
{p}randkick <skor|min-max> [jumlah] — kick acak member pasif
{p}welcome on|off [teks] · {p}goodbye on|off [teks]
{p}blockword add|del|list <kata|link:all|link:wa>
{p}akses all|admin · {p}maxwarn <n> · {p}arsip on|off
{p}aturan [isi] — atur apa yg diarsip & jadwal rekap
{p}hapus <id> — hapus item arsip

owner
{p}owner list|add|del · {p}mode public|self
{p}prefix list|add|set|del|reset
{p}shortcut list|add|del|reset — stiker/reaksi jadi perintah
{p}join <link grup> · {p}leave
{p}eval · {p}exec — kalo OWNER_EVAL nyala

{p}optout · {p}optin — berhenti/lanjut diarsip`

const OWNER_GUIDE = {
  owner: '{p}owner list\n{p}owner add @orang (atau reply/nomor)\n{p}owner del <@orang|nomor urut>',
  prefix: '{p}prefix list\n{p}prefix add <prefix>\n{p}prefix set <prefix> [prefix2 ...]\n{p}prefix del <prefix>\n{p}prefix reset',
  shortcut: '{p}shortcut list\n{p}shortcut add <perintah> — sambil reply stiker\n{p}shortcut add <emoji> <perintah> — jalan pas ada yg ngereact pake emoji itu\n{p}shortcut del <emoji|nomor>\n{p}shortcut reset',
}

/** Fills `{p}` with the first active prefix. */
function withPrefix(text: string): string {
  return text.replace(/\{p\}/g, prefixes()[0] ?? '/')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Rows of the members table that belong to one person (any of their ids). */
function memberRows(chat: string, ids: string[]): Member[] {
  const wanted = new Set(ids)
  return listMembers(chat).filter((m) => wanted.has(userPart(m.jid)))
}

/** Activity score of a person in a group, summed over their ids. */
function scoreOf(rows: Member[]): number {
  return rows.reduce((sum, m) => sum + (m.score ?? 0), 0)
}

function relativeTime(ts: number | undefined): string {
  if (!ts) return 'belum pernah'
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts)
  if (s < 60) return 'barusan'
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`
  if (s < DAY) return `${Math.floor(s / 3600)} jam lalu`
  return `${Math.floor(s / DAY)} hari lalu`
}

function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / DAY)
  const h = Math.floor((seconds % DAY) / HOUR)
  const m = Math.floor((seconds % HOUR) / 60)
  return [d && `${d}h`, h && `${h}j`, `${m}m`].filter(Boolean).join(' ')
}

/** Keeps command output inside one readable WhatsApp message. */
function clip(text: string, max = 3500): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} karakter dipotong)` : text
}

/** A valid prefix: 1-3 symbols, no letters, digits or spaces (those would swallow normal chat). */
function validPrefix(p: string): boolean {
  return /^[^\p{L}\p{N}\s]{1,3}$/u.test(p)
}

/** Text of the quoted message, if any. */
function quotedText(message: Proto.IMessage | undefined): string {
  const q = quotedRef(message)?.message
  return q?.conversation || q?.extendedTextMessage?.text || q?.imageMessage?.caption || q?.videoMessage?.caption || ''
}

/** One JID per current member of the group, for mentions (the bot itself excluded). */
async function allMembers(ctx: CommandContext): Promise<string[]> {
  const meta = await groupMeta(ctx.client, ctx.chat, true)
  const me = selfIds(ctx.client)
  return [...new Set(meta?.participants.values() ?? [])].filter((j) => !me.has(userPart(j)))
}

/** Promote or demote the member you reply to / mention / type the number of. */
async function setRole(ctx: CommandContext, action: 'promote' | 'demote'): Promise<void> {
  const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
  if (!target) return reply(ctx, 'siapa? reply atau mention orangnya')
  if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu')
  const meta = await groupMeta(ctx.client, ctx.chat)
  const jid = meta?.participants.get(userPart(target))
  if (!jid) return reply(ctx, 'dia ga ada di grup ini')
  const isAdmin = Boolean(meta?.admins.has(userPart(jid)))
  if (action === 'promote' && isAdmin) return reply(ctx, 'dia udh admin')
  if (action === 'demote' && !isAdmin) return reply(ctx, 'dia emang bukan admin')
  if (action === 'demote' && selfIds(ctx.client).has(userPart(jid))) return reply(ctx, 'masa aku nurunin diri sendiri')
  try {
    const [res] = action === 'promote' ? await ctx.client.group.promoteParticipants(ctx.chat, [jid]) : await ctx.client.group.demoteParticipants(ctx.chat, [jid])
    invalidateGroup(ctx.chat)
    if (res && res.code >= 400) return reply(ctx, `WhatsApp nolak (kode ${res.code})`)
    await reply(ctx, action === 'promote' ? `@${userPart(jid)} sekarang admin` : `@${userPart(jid)} udh bukan admin`, [jid])
  } catch (err) {
    log.warn({ err: (err as Error).message, action }, 'Role change failed')
    await reply(ctx, 'WhatsApp nolak, aku masih admin kan')
  }
}

/** WhatsApp invite code from a chat.whatsapp.com link or the bare code. */
function inviteCode(text: string): string | undefined {
  return /(?:chat\.whatsapp\.com\/(?:invite\/)?)?([0-9A-Za-z]{20,24})\b/.exec(text)?.[1]
}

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
  // kurisu-style subcommands: list / get <nama> / add <nama> <isi> / del <nama>
  let [first = '', ...rest] = ctx.args.split(/\s+/)
  if (/^(list|daftar)$/i.test(first)) first = ''
  else if (/^(get|liat|lihat|add|tambah|set)$/i.test(first) && rest.length) [first = '', ...rest] = rest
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
  help: { run: (ctx) => reply(ctx, withPrefix(HELP)) },

  ping: {
    async run(ctx) {
      const sentMs = (ctx.event.timestampSeconds ?? 0) * 1000
      const latency = sentMs ? Math.max(0, Date.now() - sentMs) : undefined
      const cpus = os.cpus()
      const total = os.totalmem()
      const used = total - os.freemem()
      await reply(
        ctx,
        [
          `pong${latency !== undefined ? ` ${latency} ms` : ''}`,
          '',
          `aktif: ${formatUptime(process.uptime())}`,
          `cpu: ${cpus[0]?.model.trim() ?? '?'} (${cpus.length} core)`,
          `ram: ${formatBytes(used)} / ${formatBytes(total)} (${Math.round((used / total) * 100)}%), bot ${formatBytes(process.memoryUsage().rss)}`,
          `os: ${os.type()} ${os.arch()}, nyala ${formatUptime(os.uptime())}`,
          `node ${process.version} · mode ${botMode()}`,
        ].join('\n'),
      )
    },
  },

  // ---------- personal ----------

  ingat: {
    async run(ctx) {
      const owner = ctx.person
      if (!ctx.args || /^(list|daftar)$/i.test(ctx.args)) {
        const list = listReminders(owner)
        return reply(
          ctx,
          list.length
            ? `pengingatmu\n\n${list.map((r) => `#${r.id} ${localTime(r.next_ts)} — ${r.message}${r.status === 'paused' ? ' (dijeda)' : ''}`).join('\n')}`
            : 'kamu ga punya pengingat aktif',
        )
      }
      const cancel = /^(batal|hapus|del|cancel)\s+#?(\d+)/i.exec(ctx.args)
      if (cancel) return reply(ctx, cancelReminder(Number(cancel[2]), owner) ? 'oke dibatalin' : 'ga nemu pengingat itu')
      const pause = /^(jeda|pause|stop)\s+#?(\d+)/i.exec(ctx.args)
      if (pause) return reply(ctx, pauseReminder(Number(pause[2]), owner) ? `oke #${pause[2]} dijeda dulu` : 'ga nemu pengingat aktif itu')
      const resume = /^(lanjut|resume|play)\s+#?(\d+)/i.exec(ctx.args)
      if (resume) {
        const res = resumeReminder(Number(resume[2]), owner)
        return reply(ctx, res.ok ? `oke lanjut, berikutnya ${localTime(res.nextTs)}` : res.reason === 'expired' ? 'waktunya udh lewat, bikin baru aja ya' : 'ga nemu pengingat yg dijeda itu')
      }
      // "/ingat add 10m | minum obat" works too (kurisu style).
      ctx = { ...ctx, args: ctx.args.replace(/^(add|tambah)\s+/i, '') }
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

  tomp3: {
    async run(ctx) {
      const res = await convertMedia(ctx.client, ctx.event, ctx.message, 'mp3')
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  tovn: {
    async run(ctx) {
      const res = await convertMedia(ctx.client, ctx.event, ctx.message, 'vn')
      if (!res.ok) await reply(ctx, res.text)
    },
  },

  togif: {
    async run(ctx) {
      const res = await convertMedia(ctx.client, ctx.event, ctx.message, 'gif')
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
      // "/rekap 100" = the last 100 messages (kurisu's summary), otherwise a period ("3 hari").
      const count = /^\d{1,4}$/.test(ctx.args) ? Math.min(1000, Math.max(10, Number(ctx.args))) : undefined
      const nth = count
        ? (db.prepare(`SELECT ts FROM messages WHERE chat = ? ORDER BY ts DESC LIMIT 1 OFFSET ?`).get(ctx.chat, count - 1) as { ts: number } | undefined)
        : undefined
      const since = count ? (nth?.ts ?? 0) : Math.floor(Date.now() / 1000) - parsePeriod(ctx.args, DAY)
      try {
        const text = await buildDigest(ctx.chat, since, count ? `rangkum ${count} pesan terakhir` : ctx.args || 'rekap')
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

  member: {
    groupOnly: true,
    async run(ctx) {
      const alt = ctx.event.key.participantAlt
      const [sub = ''] = ctx.args.split(/\s+/)
      const typedNumber = ctx.args.match(/\d{8,}/)?.[0]
      const target = resolveTarget(ctx.client, ctx.event, typedNumber) ?? ctx.sender
      const ids = await memberIds(ctx.client, ctx.chat, target)
      const rows = memberRows(ctx.chat, ids)
      const warnKey = await personOf(ctx.client, ctx.chat, target)

      if (/^set$/i.test(sub)) {
        if (!(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, alt))) return reply(ctx, 'yg bisa ubah data member cuma admin')
        const m = /^set\s+(?:@\S+\s+|\d{8,}\s+)?(score|skor|warnings?|warn|name|nama)\s+(.+?)(?:\s+@\S+)?$/i.exec(ctx.args.trim())
        if (!m) return reply(ctx, withPrefix('formatnya: reply orangnya terus\n{p}member set score 100\n{p}member set warnings 0\n{p}member set name Budi'))
        const field = m[1]!.toLowerCase()
        const value = m[2]!.trim()
        if (!rows.length && !/^warn/.test(field)) return reply(ctx, 'dia belum pernah ngechat di grup ini, belum ada datanya')
        if (/^(score|skor)$/.test(field)) {
          const n = Number.parseInt(value, 10)
          if (!Number.isFinite(n)) return reply(ctx, 'nilainya harus angka')
          const next = Math.max(0, /^[+-]/.test(value) ? scoreOf(rows) + n : n)
          // Keep the whole score on the most recent row; other ids of the same person go to 0.
          const [main, ...others] = [...rows].sort((a, b) => b.last_seen - a.last_seen)
          db.prepare(`UPDATE members SET score = ? WHERE chat = ? AND jid = ?`).run(next, ctx.chat, main!.jid)
          for (const o of others) db.prepare(`UPDATE members SET score = 0 WHERE chat = ? AND jid = ?`).run(ctx.chat, o.jid)
          return reply(ctx, `oke skornya sekarang ${next}`)
        }
        if (/^warn/.test(field)) {
          const n = Number.parseInt(value, 10)
          if (!Number.isFinite(n) || n < 0) return reply(ctx, 'jumlah warning harus angka 0 atau lebih')
          const next = /^[+-]/.test(value) ? Math.max(0, getWarns(ctx.chat, warnKey).count + n) : n
          setWarns(ctx.chat, warnKey, next)
          return reply(ctx, `oke warningnya sekarang ${next}`)
        }
        for (const r of rows) db.prepare(`UPDATE members SET name = ? WHERE chat = ? AND jid = ?`).run(value.slice(0, 60), ctx.chat, r.jid)
        return reply(ctx, `oke namanya jadi ${value.slice(0, 60)}`)
      }

      const meta = await groupMeta(ctx.client, ctx.chat)
      const inGroup = Boolean(meta?.participants.has(userPart(target)))
      const lastSeen = rows.reduce((max, r) => Math.max(max, r.last_seen), 0)
      const name = rows.find((r) => r.name)?.name ?? (target === ctx.sender ? ctx.senderName : userPart(target))
      // Only show a number we know is a phone number (LIDs look like numbers too).
      const phoneJid = [target, ...rows.map((r) => r.jid)].find((j) => j.endsWith('@s.whatsapp.net'))
      const phone = phoneJid ? userPart(phoneJid) : undefined
      const lines = [
        `${name}`,
        phone ? `nomor: ${phone}` : undefined,
        `status: ${!inGroup ? 'udh ga di grup' : meta?.admins.has(userPart(target)) ? 'admin' : 'member'}`,
        `skor: ${scoreOf(rows)}`,
        `warning: ${getWarns(ctx.chat, warnKey).count} / ${getSettings(ctx.chat).maxWarn || '∞'}`,
        `terakhir aktif: ${relativeTime(lastSeen || undefined)}`,
      ].filter(Boolean)
      if (!rows.length) lines.push('', 'belum pernah ngechat di grup ini sejak aku masuk')
      await reply(ctx, lines.join('\n'))
    },
  },

  randkick: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const [range = '', countArg = '1'] = ctx.args.split(/\s+/)
      if (!range) {
        return reply(ctx, withPrefix('{p}randkick <skor> [jumlah]\ncontoh: {p}randkick 0 5 → kick 5 member acak yg skornya 0\n{p}randkick 0-2 3 → skor 0 sampai 2\n\nadmin, aku, sama kamu ga bakal kena'))
      }
      let [min, max] = range.includes('-') ? range.split('-').map(Number) : [Number(range), Number(range)]
      const count = Number(countArg)
      if (![min, max, count].every((n) => Number.isInteger(n))) return reply(ctx, withPrefix('angkanya ga kebaca, contoh: {p}randkick 0 5'))
      if (min! > max!) [min, max] = [max, min]
      if (count < 1 || count > 50) return reply(ctx, 'jumlahnya 1 sampai 50 ya')
      if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu')

      const meta = await groupMeta(ctx.client, ctx.chat, true)
      if (!meta) return reply(ctx, 'gagal ambil daftar member grup')
      const me = selfIds(ctx.client)
      const senderIds = new Set([userPart(ctx.sender), userPart(ctx.event.key.participantAlt)])
      const candidates: Array<{ jid: string; score: number }> = []
      for (const jid of new Set(meta.participants.values())) {
        const ids = meta.aliases.get(userPart(jid)) ?? [userPart(jid)]
        if (ids.some((id) => meta.admins.has(id) || me.has(id) || senderIds.has(id) || isOwner(id))) continue
        const score = scoreOf(memberRows(ctx.chat, ids))
        if (score >= min! && score <= max!) candidates.push({ jid, score })
      }
      const label = min === max ? `${min}` : `${min}-${max}`
      if (!candidates.length) return reply(ctx, `ga ada member biasa yg skornya ${label}`)

      // Fisher-Yates shuffle, then kick one at a time with a pause so WhatsApp does not flag the account.
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!]
      }
      const kicked: Array<{ jid: string; score: number }> = []
      for (const c of candidates.slice(0, count)) {
        const res = await kick(ctx.client, ctx.chat, { jid: ctx.sender, alt: ctx.event.key.participantAlt }, c.jid)
        if (res.ok) kicked.push(c)
        await sleep(1_200)
      }
      if (!kicked.length) return reply(ctx, 'gagal ngekick, aku masih admin kan')
      await reply(
        ctx,
        `udh ${kicked.length} member dengan skor ${label} dikeluarin\n\n${kicked.map((k, i) => `${i + 1}. @${userPart(k.jid)} (skor ${k.score})`).join('\n')}`,
        kicked.map((k) => k.jid),
      )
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

  hidetag: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const text = ctx.args || quotedText(ctx.message)
      if (!text) return reply(ctx, withPrefix('mau ngumumin apa? {p}hidetag besok rapat jam 8'))
      const everyone = await allMembers(ctx)
      await sendHuman(ctx.client, ctx.chat, text, { immediate: true, mentions: everyone })
    },
  },

  tagall: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const everyone = await allMembers(ctx)
      const header = ctx.args || quotedText(ctx.message) || 'absen dulu semua'
      await sendHuman(ctx.client, ctx.chat, `${header}\n\n${everyone.map((j) => `@${userPart(j)}`).join('\n')}`, { immediate: true, mentions: everyone })
    },
  },

  promote: {
    groupOnly: true,
    adminOnly: true,
    run: (ctx) => setRole(ctx, 'promote'),
  },

  demote: {
    groupOnly: true,
    adminOnly: true,
    run: (ctx) => setRole(ctx, 'demote'),
  },

  group: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const a = ctx.args.toLowerCase()
      const action = /^(close|tutup)$/.test(a) ? ['announcement', true] : /^(open|buka)$/.test(a) ? ['announcement', false] : /^(lock|kunci)$/.test(a) ? ['restrict', true] : /^(unlock|lepas)$/.test(a) ? ['restrict', false] : undefined
      if (!action) return reply(ctx, withPrefix('{p}group close — cuma admin yg bisa chat\n{p}group open — semua bisa chat\n{p}group lock — cuma admin yg bisa ubah info grup\n{p}group unlock — semua bisa ubah info grup'))
      if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu')
      const [setting, enabled] = action as ['announcement' | 'restrict', boolean]
      try {
        await ctx.client.group.setSetting(ctx.chat, setting, enabled)
        invalidateGroup(ctx.chat)
        await reply(ctx, setting === 'announcement' ? (enabled ? 'oke grup ditutup, cuma admin yg bisa chat' : 'oke grup dibuka') : enabled ? 'oke info grup dikunci' : 'oke info grup bisa diubah semua')
      } catch (err) {
        log.warn({ err: (err as Error).message }, 'Group setting failed')
        await reply(ctx, 'WhatsApp nolak, aku masih admin kan')
      }
    },
  },

  linkgc: {
    groupOnly: true,
    async run(ctx) {
      if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu buat ambil linknya')
      const code = await ctx.client.group.queryInviteCode(ctx.chat).catch(() => undefined)
      await reply(ctx, code ? `https://chat.whatsapp.com/${code}` : 'gagal ambil link grup')
    },
  },

  revoke: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu')
      const res = await ctx.client.group.revokeInvite(ctx.chat).catch(() => undefined)
      await reply(ctx, res?.code ? `oke link lama mati, link baru:\nhttps://chat.whatsapp.com/${res.code}` : 'gagal reset link grup')
    },
  },

  setname: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const name = ctx.args.trim()
      if (!name) return reply(ctx, withPrefix('{p}setname <nama grup baru>'))
      if (name.length > 100) return reply(ctx, 'kepanjangan, maks 100 karakter')
      try {
        await ctx.client.group.setSubject(ctx.chat, name)
        invalidateGroup(ctx.chat)
        await reply(ctx, 'oke nama grup diganti')
      } catch {
        await reply(ctx, 'gagal ganti nama, mungkin info grup dikunci dan aku bukan admin')
      }
    },
  },

  setdesc: {
    groupOnly: true,
    adminOnly: true,
    async run(ctx) {
      const desc = ctx.args.trim() || quotedText(ctx.message)
      try {
        await ctx.client.group.setDescription(ctx.chat, desc || null)
        invalidateGroup(ctx.chat)
        await reply(ctx, desc ? 'oke deskripsi diganti' : 'oke deskripsi dihapus')
      } catch {
        await reply(ctx, 'gagal ganti deskripsi, mungkin info grup dikunci dan aku bukan admin')
      }
    },
  },

  del: {
    async run(ctx) {
      const quoted = quotedRef(ctx.message)
      // "/del 12" without a reply deletes an archive item, like /hapus.
      if (!quoted) return /\d/.test(ctx.args) ? commands.hapus!.run(ctx) : reply(ctx, 'reply pesan yg mau dihapus')
      const me = selfIds(ctx.client)
      const fromMe = Boolean(quoted.participant ? me.has(userPart(quoted.participant)) : !ctx.isGroup)
      if (!fromMe) {
        if (!ctx.isGroup) return reply(ctx, 'aku cuma bisa hapus pesanku sendiri di chat pribadi')
        if (!(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.event.key.participantAlt))) return reply(ctx, 'yg bisa hapus pesan orang lain cuma admin')
        if (!(await isBotAdmin(ctx.client, ctx.chat))) return reply(ctx, 'aku harus jadi admin dulu')
      }
      const target = { remoteJid: ctx.chat, id: quoted.id, fromMe, ...(ctx.isGroup && quoted.participant ? { participant: quoted.participant } : {}) }
      await ctx.client.message.send(ctx.chat, { type: 'revoke', target }).catch(async (err) => {
        log.warn({ err: (err as Error).message }, 'Delete failed')
        await reply(ctx, 'gagal hapus pesannya')
      })
    },
  },

  // ---------- owner ----------

  owner: {
    ownerOnly: true,
    async run(ctx) {
      const [sub = '', ...rest] = ctx.args.split(/\s+/)
      const fromEnv = [...config.bot.owners]
      if (!sub || /^list$/i.test(sub)) {
        const extra = extraOwners()
        const lines = [
          'owner',
          '',
          ...fromEnv.map((n) => `• ${n} (dari .env)`),
          ...extra.map((o, i) => `${i + 1}. ${o.name} — ${o.ids.join(' / ')}`),
        ]
        if (!fromEnv.length && !extra.length) lines.push('belum ada')
        return reply(ctx, `${lines.join('\n')}\n\n${withPrefix(OWNER_GUIDE.owner)}`)
      }
      if (/^(add|set|tambah)$/i.test(sub)) {
        const target = resolveTarget(ctx.client, ctx.event, ctx.args.match(/\d{8,}/)?.[0])
        if (!target) return reply(ctx, 'siapa? reply, mention, atau tulis nomornya')
        const ids = new Set(ctx.isGroup ? await memberIds(ctx.client, ctx.chat, target) : [userPart(target)])
        // Learn the LID of a phone number too, so the new owner is recognized in LID chats.
        if (target.endsWith('@s.whatsapp.net')) {
          const found = await ctx.client.profile.getLidsByPhoneNumbers([userPart(target)]).catch(() => [])
          for (const r of found) if (r.lidJid) ids.add(userPart(r.lidJid))
        }
        const name = (ctx.isGroup ? memberRows(ctx.chat, [...ids]).find((r) => r.name)?.name : undefined) ?? userPart(target)
        const added = addOwner({ ids: [...ids], name, addedBy: ctx.person, addedTs: Math.floor(Date.now() / 1000) })
        return reply(ctx, added ? `oke ${name} sekarang owner juga` : 'dia udh owner')
      }
      if (/^(del|delete|remove|hapus)$/i.test(sub)) {
        const target = resolveTarget(ctx.client, ctx.event, rest.join(' ').match(/\d{8,}/)?.[0])
        const key = target ? userPart(target) : rest[0] ?? ''
        if (fromEnv.includes(key)) return reply(ctx, 'owner dari .env cuma bisa dihapus lewat BOT_OWNERS')
        const removed = removeOwner(key)
        return reply(ctx, removed ? `oke ${removed.name} udh bukan owner` : withPrefix('ga nemu, liat nomor urutnya di {p}owner list'))
      }
      await reply(ctx, withPrefix(OWNER_GUIDE.owner))
    },
  },

  mode: {
    ownerOnly: true,
    async run(ctx) {
      const want = /^(public|publik)$/i.test(ctx.args) ? 'public' : /^(self|private|owner)$/i.test(ctx.args) ? 'self' : undefined
      if (!want) return reply(ctx, withPrefix(`mode sekarang: ${botMode()}\n\n{p}mode public — semua orang bisa pake aku\n{p}mode self — cuma owner`))
      if (want === botMode()) return reply(ctx, `udh ${want} dari tadi`)
      setBotMode(want)
      await reply(ctx, want === 'self' ? 'oke sekarang aku cuma nanggepin owner' : 'oke semua orang bisa pake aku lagi')
    },
  },

  prefix: {
    ownerOnly: true,
    async run(ctx) {
      const [sub = '', ...values] = ctx.args.split(/\s+/).filter(Boolean)
      const current = prefixes()
      if (!sub || /^list$/i.test(sub)) return reply(ctx, `prefix aktif: ${current.join('  ')}\n\n${withPrefix(OWNER_GUIDE.prefix)}`)
      if (/^reset$/i.test(sub)) {
        setPrefixes(DEFAULT_PREFIXES)
        return reply(ctx, `oke balik ke ${DEFAULT_PREFIXES.join('  ')}`)
      }
      const bad = values.filter((v) => !validPrefix(v))
      if (!values.length || bad.length) return reply(ctx, `prefix harus 1-3 simbol, bukan huruf/angka${bad.length ? ` (${bad.join(' ')} ga valid)` : ''}`)
      if (/^(add|tambah)$/i.test(sub)) return reply(ctx, `oke, prefix: ${setPrefixes([...current, ...values]).join('  ')}`)
      if (/^set$/i.test(sub)) return reply(ctx, `oke, prefix: ${setPrefixes(values).join('  ')}`)
      if (/^(del|delete|remove|hapus)$/i.test(sub)) {
        const left = current.filter((p) => !values.includes(p))
        if (!left.length) return reply(ctx, 'minimal harus ada 1 prefix')
        return reply(ctx, `oke, prefix: ${setPrefixes(left).join('  ')}`)
      }
      await reply(ctx, withPrefix(OWNER_GUIDE.prefix))
    },
  },

  shortcut: {
    ownerOnly: true,
    async run(ctx) {
      const [sub = '', ...rest] = ctx.args.split(/\s+/).filter(Boolean)
      const s = shortcuts()
      const stickerList = Object.entries(s.stickers)
      const emojiList = Object.entries(s.emojis)
      if (!sub || /^list$/i.test(sub)) {
        if (!stickerList.length && !emojiList.length) return reply(ctx, `belum ada shortcut\n\n${withPrefix(OWNER_GUIDE.shortcut)}`)
        const lines = [
          'shortcut',
          '',
          ...stickerList.map(([hash, line], i) => `${i + 1}. stiker ${hash.slice(0, 8)}… → ${line}`),
          ...emojiList.map(([emoji, line], i) => `${stickerList.length + i + 1}. react ${emoji} → ${line}`),
        ]
        return reply(ctx, lines.join('\n'))
      }
      if (/^reset$/i.test(sub)) {
        saveShortcuts({ stickers: {}, emojis: {} })
        return reply(ctx, 'oke semua shortcut dihapus')
      }
      if (/^(add|set|tambah)$/i.test(sub)) {
        const sticker = quotedRef(ctx.message)?.message?.stickerMessage?.fileSha256
        if (sticker) {
          const line = rest.join(' ')
          if (!parseCommand(line, false)) return reply(ctx, withPrefix('perintahnya ga ada, contoh: {p}shortcut add toimg (sambil reply stiker)'))
          s.stickers[Buffer.from(sticker).toString('hex')] = line.replace(/^[^\p{L}]+/u, '')
          saveShortcuts(s)
          return reply(ctx, `oke, kirim stiker itu = ${line}`)
        }
        const [emoji = '', ...cmd] = rest
        const line = cmd.join(' ')
        if (!/\p{Extended_Pictographic}/u.test(emoji) || !parseCommand(line, false)) return reply(ctx, withPrefix(OWNER_GUIDE.shortcut))
        s.emojis[emoji] = line.replace(/^[^\p{L}]+/u, '')
        saveShortcuts(s)
        return reply(ctx, `oke, react ${emoji} ke pesan = ${line} buat pesan itu`)
      }
      if (/^(del|delete|remove|hapus)$/i.test(sub)) {
        const key = rest[0] ?? ''
        const all = [...stickerList.map(([k]) => ['stickers', k] as const), ...emojiList.map(([k]) => ['emojis', k] as const)]
        const hit = /^\d+$/.test(key) ? all[Number(key) - 1] : all.find(([, k]) => k === key)
        if (!hit) return reply(ctx, withPrefix('ga nemu, liat nomornya di {p}shortcut list'))
        delete s[hit[0]][hit[1]]
        saveShortcuts(s)
        return reply(ctx, 'oke dihapus')
      }
      await reply(ctx, withPrefix(OWNER_GUIDE.shortcut))
    },
  },

  join: {
    ownerOnly: true,
    async run(ctx) {
      const code = inviteCode(ctx.args || quotedRef(ctx.message)?.message?.conversation || quotedRef(ctx.message)?.message?.extendedTextMessage?.text || '')
      if (!code) return reply(ctx, withPrefix('kirim link grupnya, contoh: {p}join https://chat.whatsapp.com/xxxx'))
      const info = await ctx.client.group.queryGroupInviteInfo(code).catch(() => undefined)
      try {
        const md = await ctx.client.group.joinGroupViaInvite(code)
        await reply(ctx, `oke udh masuk ${md?.subject ?? info?.subject ?? 'grupnya'}`)
      } catch (err) {
        const message = (err as Error).message ?? ''
        // Groups with membership approval answer without a <group> node: the request is pending.
        if (/expected <group> node/i.test(message)) return reply(ctx, `udh minta masuk ${info?.subject ?? 'grupnya'}, tinggal nunggu di-acc admin`)
        log.warn({ err: message }, 'Join via invite failed')
        await reply(ctx, `gagal masuk: ${message.slice(0, 120) || 'link ga valid atau udh kedaluwarsa'}`)
      }
    },
  },

  leave: {
    groupOnly: true,
    ownerOnly: true,
    async run(ctx) {
      await reply(ctx, 'dadah semua 👋')
      await sleep(1_000)
      try {
        await ctx.client.group.leaveGroup([ctx.chat])
        invalidateGroup(ctx.chat)
      } catch (err) {
        log.warn({ err: (err as Error).message, chat: ctx.chat }, 'Leave failed')
        await reply(ctx, 'eh gagal keluar 😭')
      }
    },
  },

  eval: {
    ownerOnly: true,
    async run(ctx) {
      if (!config.bot.ownerEval) return reply(ctx, 'fitur eval mati (OWNER_EVAL=false di .env)')
      const code = ctx.args || quotedRef(ctx.message)?.message?.conversation || ''
      if (!code) return reply(ctx, withPrefix('contoh: {p}eval process.uptime()'))
      const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>
      let fn: (...a: unknown[]) => Promise<unknown>
      try {
        fn = new AsyncFunction('ctx', 'client', 'db', 'config', `return (${code}\n)`) // a single expression
      } catch {
        fn = new AsyncFunction('ctx', 'client', 'db', 'config', code) // statements (use return)
      }
      try {
        const result = await fn(ctx, ctx.client, db, config)
        await reply(ctx, clip(typeof result === 'string' ? result : inspect(result, { depth: 2 })))
      } catch (err) {
        await reply(ctx, clip(`error: ${(err as Error).stack ?? String(err)}`, 1500))
      }
    },
  },

  exec: {
    ownerOnly: true,
    async run(ctx) {
      if (!config.bot.ownerEval) return reply(ctx, 'fitur exec mati (OWNER_EVAL=false di .env)')
      if (!ctx.args) return reply(ctx, withPrefix('contoh: {p}exec ls'))
      const out = await new Promise<string>((resolve) => {
        exec(ctx.args, { timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          resolve([stdout, stderr, err && !stdout && !stderr ? err.message : ''].filter(Boolean).join('\n').trim() || '(ga ada output)')
        })
      })
      await reply(ctx, clip(out))
    },
  },
}

const ALIASES: Record<string, string> = {
  bantuan: 'help', menu: 'help', search: 'cari', links: 'link', files: 'file', rangkum: 'rekap', summary: 'rekap', digest: 'rekap',
  ringkas: 'rekap', analisa: 'analisis', analyze: 'analisis', rule: 'aturan', delete: 'hapus', reminder: 'ingat', ingetin: 'ingat',
  catat: 'note', notes: 'note', s: 'sticker', stiker: 'sticker', stk: 'sticker', dl: 'download', unduh: 'download',
  tts: 'vn', say: 'vn', ngomong: 'vn', toimage: 'toimg', leaderboard: 'board', top: 'board', access: 'akses', bw: 'blockword',
  // kurisu names
  gmode: 'akses', botaccess: 'akses', user: 'member', info: 'member', owners: 'owner', masuk: 'join', out: 'leave', keluar: 'leave',
  sc: 'shortcut', shortcuts: 'shortcut', speed: 'ping', status: 'ping', ev: 'eval', $: 'exec', sh: 'exec',
  badword: 'blockword', gnotes: 'gnote', smeme: 'sticker', stickermeme: 'sticker', colong: 'take', wm: 'take', swm: 'take',
  tovid: 'toimg', tovideo: 'toimg', remind: 'ingat', alarm: 'ingat', '>': 'eval', '>>': 'eval',
  // common WhatsApp-bot names
  tosticker: 'sticker', tostiker: 'sticker', stik: 'sticker', toaudio: 'tomp3', tomusic: 'tomp3', mp3: 'tomp3', toptt: 'tovn', tovoice: 'tovn',
  h: 'hidetag', everyone: 'tagall', all: 'tagall', admin: 'promote', unadmin: 'demote', gc: 'group', grup: 'group',
  buka: 'group', tutup: 'group', linkgroup: 'linkgc', linkgrup: 'linkgc', resetlink: 'revoke', setsubject: 'setname',
  setnama: 'setname', setdeskripsi: 'setdesc', d: 'del',
}

/** Aliases that carry their own argument, e.g. "/tutup" = "/group close". */
const ALIAS_ARGS: Record<string, string> = { buka: 'open', tutup: 'close' }

/**
 * Parses "<prefix><command> args". The prefixes are the ones set with /prefix.
 * With requirePrefix = false a bare "toimg" also parses (shortcut command lines).
 */
export function parseCommand(text: string, requirePrefix = true): { name: string; args: string } | undefined {
  const t = text.trim()
  const prefix = prefixes()
    .filter((p) => t.startsWith(p))
    .sort((a, b) => b.length - a.length)[0]
  if (!prefix && requirePrefix) return undefined
  const m = /^([a-z0-9]+|\$|>>?)(?![\p{L}\p{N}])\s*([\s\S]*)$/iu.exec(t.slice(prefix?.length ?? 0))
  if (!m) return undefined
  const name = m[1]!.toLowerCase()
  const resolved = commands[name] ? name : ALIASES[name]
  if (!resolved) return undefined
  const args = m[2]!.trim()
  return { name: resolved, args: ALIAS_ARGS[name] && !args ? ALIAS_ARGS[name] : args }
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
