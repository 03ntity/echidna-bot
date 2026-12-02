import { z } from 'zod'
import type { WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { itemsForPrompt, localTime } from '../chat/format'
import { config } from '../config'
import { getMember, listItems, topMembers } from '../db'
import { searchArchive } from '../memory/archive'
import { addMemories, CATEGORIES, deleteMemories, forgetPerson, formatMemories, getMemory, recall, type Category } from '../memory/store'
import { kick, resolveTarget, unwarn, warn } from '../features/moderation'
import { deleteNote, getNote, groupScope, listNotes, personalScope, saveNote } from '../features/notes'
import { cancelReminder, createReminder, listReminders } from '../features/reminders'
import { getSettings } from '../features/settings'
import { getWarns } from '../features/warnings'
import { groupMeta, isBotAdmin, isGroupAdmin } from '../wa/groups'
import { userPart } from '../wa/message'
import { downloadAndSend, makeSticker } from '../media/actions'
import { isMediaUrl } from '../media/downloader'
import { sendVoiceNote } from '../media/send'
import { ttsEnabled } from '../media/tts'
import type { Tool } from './llm'

/** Everything a tool may need about the current turn. */
export interface ToolContext {
  client: WaClient
  event: WaIncomingMessageEvent
  chat: string
  isGroup: boolean
  sender: string
  senderAlt?: string
  senderName: string
  /** Canonical person id of the sender (phone number when known). */
  person: string
}

const group = (ctx: ToolContext) => ctx.isGroup
const fmtTime = (sec: number) => localTime(sec)

const searchArchiveTool: Tool<ToolContext> = {
  name: 'search_archive',
  description: "Search this group's archive of shared links, files, announcements, decisions and deadlines. Use when someone asks for something that was shared before.",
  schema: z.object({ query: z.string().describe('What they are looking for, e.g. "form lomba", "link desain figma".') }),
  available: group,
  async run({ query }: { query: string }, ctx) {
    const found = await searchArchive(ctx.chat, query, 8)
    return found.length ? itemsForPrompt(found) : `Nothing archived matches "${query}". Recent items:\n${itemsForPrompt(listItems({ chat: ctx.chat, limit: 5 }))}`
  },
}

const createReminderTool: Tool<ToolContext> = {
  name: 'create_reminder',
  description:
    'Schedule a reminder that the bot will send in this chat. Schedule formats: "10m", "2h", "1d", "20:30", "2026-11-18 08:00", "daily 08:00", "weekly senin 07:00", "monthly 1 09:00" (local time). Resolve words like "besok jam 7" into the absolute format using the current date.',
  schema: z.object({
    schedule: z.string(),
    message: z.string().describe('What to remind about, written as the message the person should receive.'),
    rewrite: z.boolean().describe('True to have the bot phrase the reminder naturally when it is sent; false to send the exact text.'),
  }),
  async run(args: { schedule: string; message: string; rewrite: boolean }, ctx) {
    const res = createReminder({ chat: ctx.chat, owner: ctx.person, ownerJid: ctx.sender, ownerName: ctx.senderName, schedule: args.schedule, message: args.message, rewrite: args.rewrite })
    return res.ok ? `Reminder #${res.reminder.id} set for ${fmtTime(res.reminder.next_ts)} (${res.reminder.schedule}).` : `Could not create reminder: ${res.reason}.`
  },
}

const listRemindersTool: Tool<ToolContext> = {
  name: 'list_reminders',
  description: "List the sender's active reminders.",
  schema: z.object({}),
  async run(_args, ctx) {
    const list = listReminders(ctx.person)
    return list.length
      ? list.map((r) => `#${r.id} ${fmtTime(r.next_ts)} (${r.schedule})${r.status === 'paused' ? ' [paused]' : ''}: ${r.message}`).join('\n')
      : 'No active reminders.'
  },
}

const cancelReminderTool: Tool<ToolContext> = {
  name: 'cancel_reminder',
  description: "Cancel one of the sender's reminders by id (get ids from list_reminders).",
  schema: z.object({ id: z.number().int() }),
  async run({ id }: { id: number }, ctx) {
    return cancelReminder(id, ctx.person) ? `Reminder #${id} cancelled.` : `No active reminder #${id} for this person.`
  },
}

const scopeSchema = z.enum(['personal', 'group']).describe('"group" = shared note of this group, "personal" = only for the sender.')
function scopeFor(scope: 'personal' | 'group', ctx: ToolContext): string | undefined {
  if (scope === 'group') return ctx.isGroup ? groupScope(ctx.chat) : undefined
  return personalScope(ctx.person)
}

const saveNoteTool: Tool<ToolContext> = {
  name: 'save_note',
  description: 'Save or overwrite a named note (e.g. rules, bank account for dues, wifi password, a list). Group notes can only be written by group admins.',
  schema: z.object({ scope: scopeSchema, name: z.string(), content: z.string() }),
  async run(args: { scope: 'personal' | 'group'; name: string; content: string }, ctx) {
    const scope = scopeFor(args.scope, ctx)
    if (!scope) return 'Group notes only exist inside a group.'
    if (args.scope === 'group' && !(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.senderAlt))) return 'Only group admins can write group notes.'
    const res = saveNote(scope, args.name, args.content, ctx.senderName)
    return res.ok ? `Saved note "${res.note.name}".` : `Could not save: ${res.reason}.`
  },
}

const getNoteTool: Tool<ToolContext> = {
  name: 'get_note',
  description: 'Read a named note.',
  schema: z.object({ scope: scopeSchema, name: z.string() }),
  async run(args: { scope: 'personal' | 'group'; name: string }, ctx) {
    const scope = scopeFor(args.scope, ctx)
    const note = scope && getNote(scope, args.name)
    return note ? `Note "${note.name}" (by ${note.author}, ${fmtTime(note.updated_ts)}):\n${note.content}` : `No note named "${args.name}".`
  },
}

const listNotesTool: Tool<ToolContext> = {
  name: 'list_notes',
  description: 'List note names, optionally filtered by a keyword.',
  schema: z.object({ scope: scopeSchema, query: z.string().optional() }),
  async run(args: { scope: 'personal' | 'group'; query?: string }, ctx) {
    const scope = scopeFor(args.scope, ctx)
    const notes = scope ? listNotes(scope, args.query) : []
    return notes.length ? notes.map((n) => `- ${n.name}: ${n.content.slice(0, 60).replace(/\n/g, ' ')}`).join('\n') : 'No notes.'
  },
}

const deleteNoteTool: Tool<ToolContext> = {
  name: 'delete_note',
  description: 'Delete a named note. Group notes can only be deleted by group admins.',
  schema: z.object({ scope: scopeSchema, name: z.string() }),
  async run(args: { scope: 'personal' | 'group'; name: string }, ctx) {
    const scope = scopeFor(args.scope, ctx)
    if (!scope) return 'Group notes only exist inside a group.'
    if (args.scope === 'group' && !(await isGroupAdmin(ctx.client, ctx.chat, ctx.sender, ctx.senderAlt))) return 'Only group admins can delete group notes.'
    return deleteNote(scope, args.name) ? `Deleted "${args.name}".` : `No note named "${args.name}".`
  },
}

const groupInfoTool: Tool<ToolContext> = {
  name: 'get_group_info',
  description: "Facts about this group: name, member and admin counts, description/written rules, the bot's role and the group's bot settings.",
  schema: z.object({}),
  available: group,
  async run(_args, ctx) {
    const meta = await groupMeta(ctx.client, ctx.chat)
    const s = getSettings(ctx.chat)
    return [
      `name: ${meta?.subject ?? '?'}`,
      `members: ${meta?.participantCount ?? '?'}, admins: ${meta ? new Set([...meta.admins]).size : '?'}`,
      `bot is admin: ${await isBotAdmin(ctx.client, ctx.chat)}`,
      `description / rules: ${meta?.description?.trim() || '(none written)'}`,
      `settings: archive ${s.archive ? 'on' : 'off'}, welcome ${s.welcome ? 'on' : 'off'}, goodbye ${s.goodbye ? 'on' : 'off'}, access ${s.access}, max warnings ${s.maxWarn}, blocked patterns ${s.blockwords.length}`,
      `most active: ${topMembers(ctx.chat, 5).map((m) => `${m.name ?? userPart(m.jid)} (${m.score})`).join(', ') || '-'}`,
    ].join('\n')
  },
}

const memberInfoTool: Tool<ToolContext> = {
  name: 'get_member_info',
  description: 'Facts about one member: admin or not, warnings, activity score, last seen. Target = phone number, or leave empty to use the mentioned/replied person, or "me" for the sender.',
  schema: z.object({ target: z.string().optional() }),
  available: group,
  async run({ target }: { target?: string }, ctx) {
    const jid = target === 'me' ? ctx.sender : resolveTarget(ctx.client, ctx.event, target) ?? ctx.sender
    const id = userPart(jid)
    const meta = await groupMeta(ctx.client, ctx.chat)
    const m = getMember(ctx.chat, jid) ?? getMember(ctx.chat, meta?.participants.get(id) ?? '')
    const warns = getWarns(ctx.chat, meta?.persons.get(id) ?? id)
    return [
      `member: ${m?.name ?? id}`,
      `in group: ${meta ? meta.participants.has(id) : '?'}, admin: ${meta ? meta.admins.has(id) : '?'}`,
      `warnings: ${warns.count}/${getSettings(ctx.chat).maxWarn}${warns.reasons.length ? ` (${warns.reasons.join('; ')})` : ''}`,
      `activity score: ${m?.score ?? 0}, last seen: ${m ? fmtTime(m.last_seen) : 'unknown'}`,
    ].join('\n')
  },
}

const moderateTool: Tool<ToolContext> = {
  name: 'moderate_member',
  description:
    'Warn, clear warnings, or kick a group member. ONLY when a group admin explicitly asks. Target = phone number, or leave empty to use the mentioned/replied person. Permission checks happen inside the tool.',
  schema: z.object({
    action: z.enum(['warn', 'unwarn', 'kick']),
    target: z.string().optional(),
    reason: z.string().optional(),
  }),
  available: group,
  async run(args: { action: 'warn' | 'unwarn' | 'kick'; target?: string; reason?: string }, ctx) {
    const target = resolveTarget(ctx.client, ctx.event, args.target)
    if (!target) return 'No target: ask them to mention or reply to the member.'
    const actor = { jid: ctx.sender, alt: ctx.senderAlt }
    const res =
      args.action === 'kick' ? await kick(ctx.client, ctx.chat, actor, target)
      : args.action === 'unwarn' ? await unwarn(ctx.client, ctx.chat, actor, target)
      : await warn(ctx.client, ctx.chat, actor, target, args.reason ?? '')
    return res.ok ? `Done: ${res.text}.` : `Refused: ${res.reason}.`
  },
}

const webSearchTool: Tool<ToolContext> = {
  name: 'web_search',
  description: 'Search the web for current facts (news, prices, schedules, things you do not know). Summarize the results casually afterwards.',
  schema: z.object({ query: z.string() }),
  available: () => Boolean(config.search.tavilyKey),
  async run({ query }: { query: string }) {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.search.tavilyKey}` },
      body: JSON.stringify({ query: query.slice(0, 300), search_depth: 'basic', include_answer: true, max_results: 4 }),
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return `Search failed (HTTP ${res.status}).`
    const data = (await res.json()) as { answer?: string; results?: Array<{ title: string; url: string; content: string }> }
    const lines = data.answer ? [`summary: ${data.answer}`] : []
    for (const r of data.results ?? []) lines.push(`- ${r.title} (${r.url}): ${r.content.replace(/\s+/g, ' ').slice(0, 400)}`)
    return lines.join('\n') || 'No results.'
  },
}

const stickerTool: Tool<ToolContext> = {
  name: 'create_sticker',
  description:
    'Turn the image/video/sticker in this message, the message it replies to, or a media link into a WhatsApp sticker and send it. Use when the person wants a sticker or meme sticker, even without saying the word "stiker". Optional meme text.',
  schema: z.object({
    url: z.string().optional().describe('A media link to use instead of an attached/quoted file.'),
    top_text: z.string().optional(),
    bottom_text: z.string().optional(),
  }),
  async run(args: { url?: string; top_text?: string; bottom_text?: string }, ctx) {
    const res = await makeSticker(ctx.client, ctx.event, ctx.event.message ?? undefined, args.url ?? '', { top: args.top_text, bottom: args.bottom_text })
    return res.ok ? 'Sticker sent. Reply with at most a few words, or [NO_REPLY].' : `Failed: ${res.text}`
  },
}

const downloadTool: Tool<ToolContext> = {
  name: 'download_media',
  description: 'Download a video/audio/image from a social-media link (TikTok, Instagram, YouTube, X, Facebook...) and send the file into the chat. Only when the person asks to download/save/send it, not just to watch or explain it.',
  schema: z.object({ url: z.string(), audio_only: z.boolean().optional().describe('True for "mp3"/"audionya aja".') }),
  async run(args: { url: string; audio_only?: boolean }, ctx) {
    if (!isMediaUrl(args.url)) return 'Unsupported link: only social-media platforms can be downloaded.'
    const res = await downloadAndSend(ctx.client, ctx.event, args.url, Boolean(args.audio_only))
    return res.ok ? `Done, ${res.text}. Reply with at most a few words, or [NO_REPLY].` : `Failed: ${res.text}`
  },
}

const voiceTool: Tool<ToolContext> = {
  name: 'send_voice_note',
  description: 'Say something as a WhatsApp voice note in your own voice. Use when the person asks you to talk/speak/send a VN ("ngomong dong", "vn in"). The text is spoken exactly; keep it short and in your style.',
  schema: z.object({ text: z.string() }),
  available: () => config.tts.replyMode !== 'off' || Boolean(config.tts.model) || config.tts.provider === 'edge',
  async run({ text }: { text: string }, ctx) {
    if (!(await ttsEnabled())) return 'Voice is not available right now; answer in text.'
    const sent = await sendVoiceNote(ctx.client, ctx.chat, text, ctx.isGroup ? ctx.event : undefined)
    return sent ? 'Voice note sent. Output [NO_REPLY] unless you must add something.' : 'Voice failed; answer in text.'
  },
}

const recallTool: Tool<ToolContext> = {
  name: 'recall_memory',
  description: 'Look up more of what you remember about the sender (the memory shown to you is only a short selection). Use when they ask "inget ga ...", or you need a detail about them.',
  schema: z.object({ query: z.string() }),
  available: () => config.memory.enabled,
  async run({ query }: { query: string }, ctx) {
    const list = await recall({ subject: ctx.person, chat: ctx.chat, isGroup: ctx.isGroup, query, limit: 20 })
    return list.length ? formatMemories(list) : 'Nothing remembered about that.'
  },
}

const rememberTool: Tool<ToolContext> = {
  name: 'remember_fact',
  description: 'Save something about the sender right away when they explicitly ask you to remember it ("inget ya...", "jangan lupa aku..."). Everything else is remembered automatically; do not call this for normal chat.',
  schema: z.object({
    fact: z.string().describe('Short Indonesian statement about the sender, without their name.'),
    category: z.enum(CATEGORIES),
    importance: z.number().int().min(1).max(5),
    date: z.string().nullable().describe('"MM-DD" yearly, "YYYY-MM-DD" one-off, or null.'),
  }),
  available: () => config.memory.enabled,
  async run(args: { fact: string; category: Category; importance: number; date: string | null }, ctx) {
    await addMemories([{ subject: ctx.person, subjectName: ctx.senderName, chat: ctx.chat, fact: args.fact, category: args.category, importance: args.importance, date: args.date }])
    return 'Remembered.'
  },
}

const forgetTool: Tool<ToolContext> = {
  name: 'forget_memory',
  description: 'Forget things about the sender when they ask ("lupain itu", "hapus semua yg kamu tau tentang aku"). Pass ids from the memory/recall list, or all=true to forget everything about them.',
  schema: z.object({ ids: z.array(z.number().int()).optional(), all: z.boolean().optional() }),
  available: () => config.memory.enabled,
  async run(args: { ids?: number[]; all?: boolean }, ctx) {
    const subject = ctx.person
    if (args.all) return `Forgot ${forgetPerson(subject)} things about them.`
    const own = (args.ids ?? []).filter((id) => getMemory(id)?.subject === subject)
    return own.length ? `Forgot ${deleteMemories(own)} thing(s).` : 'Nothing matching to forget.'
  },
}

export const tools: Tool<ToolContext>[] = [
  recallTool,
  rememberTool,
  forgetTool,
  stickerTool,
  downloadTool,
  voiceTool,
  searchArchiveTool,
  createReminderTool,
  listRemindersTool,
  cancelReminderTool,
  saveNoteTool,
  getNoteTool,
  listNotesTool,
  deleteNoteTool,
  groupInfoTool,
  memberInfoTool,
  moderateTool,
  webSearchTool,
]
