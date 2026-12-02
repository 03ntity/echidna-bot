import { isGroupJid, type WaClient, type WaIncomingMessageEvent } from 'zapo-js'
import { complete, describeError } from './ai/llm'
import { personaSystem, styleExamplesFor } from './ai/persona'
import { voiceNoteText } from './analyze/media'
import { captureMessage, looksImportant } from './capture/capture'
import { noteMedia, respond } from './chat/responder'
import { parseCommand, runCommand } from './commands'
import { config } from './config'
import { bumpScore, getRule, isOptedOut, saveMessage, touchMember } from './db'
import { hasDigest, scheduleDigest, startSchedulers } from './digest'
import { enforceBlockwords } from './features/moderation'
import { getSettings } from './features/settings'
import { log } from './logger'
import { sendVoiceNote } from './media/send'
import { backfillItemVectors } from './memory/archive'
import { startMemoryWorker } from './memory/extract'
import { backfillMemoryVectors } from './memory/store'
import { createWaClient, selfIds } from './wa/client'
import { groupName, invalidateGroup, isAllowedGroup, isGroupAdmin, resolveConfiguredLids } from './wa/groups'
import { extractText, mediaInfo, mentionedJids, messageKind, quotedRef, senderOf, senderPersonId, unwrap, userPart } from './wa/message'
import { sendHuman } from './wa/sender'

/** Small concurrency gate so a burst of messages does not fire dozens of LLM calls at once. */
function limiter(max: number) {
  let active = 0
  const waiting: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((r) => waiting.push(r))
    active++
    try {
      return await fn()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}
const captureGate = limiter(2)
const replyGate = limiter(4)

/** Messages older than this when they arrive (offline backlog) are stored but not answered or executed. */
const STALE_SECONDS = 5 * 60

function addressedToBot(client: WaClient, text: string | undefined, message: WaIncomingMessageEvent['message']): boolean {
  const me = selfIds(client)
  if (mentionedJids(message).some((jid) => me.has(userPart(jid)))) return true
  const quoted = quotedRef(message)
  if (quoted?.participant && me.has(userPart(quoted.participant))) return true
  const name = config.bot.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return Boolean(text && new RegExp(`(^|\\s)(hai |halo |oi |woi |eh |p )?${name}\\b`, 'i').test(text.trim()))
}

async function onMessage(client: WaClient, event: WaIncomingMessageEvent): Promise<void> {
  const chat = event.key.remoteJid
  if (!chat || event.key.isBroadcast || event.key.isNewsletter) return
  const isGroup = isGroupJid(chat)
  if (isGroup && !isAllowedGroup(chat)) return

  const message = unwrap(event.message)
  if (!message || message.reactionMessage) return

  // Edits: an edited message must pass the same filter as a new one.
  const edited = unwrap(message.protocolMessage?.editedMessage)
  if (message.protocolMessage) {
    if (isGroup && edited && !event.key.fromMe) await enforceBlockwords(client, event, extractText(edited), senderOf(event))
    return
  }
  if (message.senderKeyDistributionMessage && !extractText(message) && !mediaInfo(message)) return

  const sender = senderOf(event)
  const senderName = event.pushName ?? userPart(sender)
  const person = senderPersonId(event)
  let text = extractText(message)
  const media = mediaInfo(message)
  const ts = event.timestampSeconds ?? Math.floor(Date.now() / 1000)
  const stale = Math.floor(Date.now() / 1000) - ts > STALE_SECONDS
  const quoted = quotedRef(message)
  const optedOut = isGroup && !event.key.fromMe && isOptedOut(chat, sender)
  const addressed = !event.key.fromMe && (!isGroup || addressedToBot(client, text, message))

  // Voice notes become text when someone talks to the bot with one.
  if (media?.kind === 'audio' && addressed && !text && !stale) {
    const heard = await voiceNoteText(client, event)
    if (heard) text = `(voice note) ${heard}`
  }

  if (!optedOut) {
    saveMessage({
      chat,
      id: event.key.id,
      sender: event.key.fromMe ? 'me' : sender,
      sender_name: event.key.fromMe ? config.bot.name : senderName,
      ts,
      kind: messageKind(message),
      text: text ?? (media ? `<${media.kind}${media.fileName ? ': ' + media.fileName : ''}>` : null),
      quoted_id: quoted?.id ?? null,
      from_me: event.key.fromMe ? 1 : 0,
      person,
    })
  }
  if (event.key.fromMe) return
  // Remember photos/videos/stickers/files so a later "gambar apa ini?" can find them.
  if (media && media.kind !== 'audio' && !optedOut) noteMedia(event)

  if (isGroup) {
    // Moderation runs before anything else; a removed message gets no further processing.
    if (!stale && (await enforceBlockwords(client, event, text, sender))) return
    if (!optedOut) {
      touchMember(chat, sender, event.pushName ?? null, ts)
      bumpScore(chat, sender, ts)
    }
    // Groups first seen after startup get their recap schedule (keeping any custom rule).
    if (!hasDigest(chat)) scheduleDigest(client, chat, getRule(chat)?.digest_cron)
  }

  // Backlog delivered after downtime: kept for history and memory, but not answered or executed hours late.
  if (stale) return

  const settings = isGroup ? getSettings(chat) : undefined
  const allowedToUse = !settings || settings.access === 'all' || (await isGroupAdmin(client, chat, sender, event.key.participantAlt))

  log.info(
    { chat, from: senderName, addressed, allowed: allowedToUse, text: (text ?? `<${media?.kind ?? 'unknown'}>`).slice(0, 80) },
    'Incoming message',
  )

  // 1) Commands. Opting out of (or back into) archiving is always allowed, even in admin-only groups.
  const command = text ? parseCommand(text) : undefined
  if (command) {
    const privacyCommand = command.name === 'optout' || command.name === 'optin'
    if (!privacyCommand && (!allowedToUse || optedOut)) return
    await replyGate(() =>
      runCommand(command.name, { client, event, message, chat, isGroup, sender, senderName, person, args: command.args }),
    )
    return
  }

  // 2) Conversation: every private message, or group messages addressed to the bot.
  // Messages with nothing to answer (location, contact card, pin...) are ignored.
  const hasContent = Boolean(text || media || quoted)
  if (addressed && allowedToUse && hasContent) {
    await replyGate(async () => {
      const t0 = Date.now()
      const out = await respond({ client, event, message, text: text ?? (media ? `[sent a ${media.kind}]` : ''), isGroup, sender, senderName })
      log.info({ chat, ms: Date.now() - t0, reply: out ? out.slice(0, 80) : '(no reply)' }, 'LLM answered')
      if (!out) return
      const mode = config.tts.replyMode
      const wantVoice = mode === 'voice' || mode === 'both' || (mode === 'auto' && media?.kind === 'audio')
      // Lists and links read badly aloud; those stay text.
      const speakable = out.length <= config.tts.maxChars && !/https?:\/\/|^\s*\d+[.)]/m.test(out)
      const spoke = wantVoice && speakable && (await sendVoiceNote(client, chat, out, isGroup ? event : undefined))
      if (!spoke || mode === 'both') await sendHuman(client, chat, out, { quote: isGroup ? event : undefined })
    })
    return
  }

  // 3) Silent archiving in groups.
  if (!isGroup || optedOut || !settings?.archive || !looksImportant(text, media)) return
  await captureGate(async () => {
    const { duplicates } = await captureMessage(client, event, text, message)
    const old = duplicates.find((d) => d.msg_id !== event.key.id && ts - d.ts > 3600)
    if (old && Math.random() < 0.6) {
      await sendHuman(client, chat, `itu udh pernah dishare ${old.sender_name ?? 'orang'} ${old.seen_count > 2 ? 'beberapa kali' : 'sebelumnya'} btw\n(#${old.id} ${old.title})`, { quote: event })
    }
  })
}

/** Welcome / goodbye text: the group's template, or a short line generated in persona. */
async function greeting(kind: 'welcome' | 'goodbye', names: string, template: string, subject: string): Promise<string> {
  if (template) return template.replace(/\{user\}/g, names).replace(/\{group\}/g, subject)
  try {
    return await complete({
      system: personaSystem(),
      content: `${styleExamplesFor(kind === 'welcome' ? 'halo selamat datang' : 'dadah')}\n\n<task>${kind === 'welcome' ? `Welcome ${names} who just joined the group "${subject}". Mention them exactly as written (${names}). Tell them they can type /help to see what you can do.` : `Say a short goodbye about ${names} who just left the group "${subject}". Write the names exactly as given.`} One or two bubbles.</task>`,
      maxTokens: 200,
    })
  } catch (err) {
    describeError(err)
    return kind === 'welcome' ? `haii ${names}, welcome yaa\nketik /help kalo mau tau aku bisa apa` : `dadah ${names} 👋`
  }
}

async function introduce(client: WaClient, chat: string): Promise<void> {
  await sendHuman(
    client,
    chat,
    `haii aku ${config.bot.name}\n\nmention atau reply aku buat ngobrol\naku juga bisa nyatet, ingetin, liat gambar/video/vn, sama bantu admin\nketik /help ya\n\naku nyimpen link & info penting yg dishare biar gampang dicari, kalo ga mau ketik /optout`,
    { immediate: true },
  )
}

async function main(): Promise<void> {
  const client = await createWaClient()

  client.on('message', (event) => {
    onMessage(client, event).catch((err) => log.error({ err }, 'Message handler failed'))
  })

  // The bot's own sends do not come back as `message` events, so record them
  // here: without them the bot cannot see what it already said.
  client.on('message_send', (event) => {
    const m = unwrap(event.message)
    if (!m || !event.id || m.reactionMessage || m.protocolMessage) return
    const media = mediaInfo(m)
    const text = extractText(m) ?? (media ? `<${media.kind}>` : undefined)
    if (!text) return
    saveMessage({
      chat: event.to,
      id: event.id,
      sender: 'me',
      sender_name: config.bot.name,
      ts: Math.floor(Date.now() / 1000),
      kind: messageKind(m),
      text,
      quoted_id: quotedRef(m)?.id ?? null,
      from_me: 1,
      person: 'me',
    })
  })

  client.on('group', (event) => {
    const chat = event.groupJid
    if (!chat || !isAllowedGroup(chat)) return
    if (['add', 'remove', 'promote', 'demote'].includes(event.action)) invalidateGroup(chat)
    const me = selfIds(client)
    const isMe = (p: { jid?: string; lidJid?: string; phoneJid?: string }) => [p.jid, p.lidJid, p.phoneJid].some((j) => j && me.has(userPart(j)))
    const participants = event.participants ?? []
    if (event.action === 'add' && participants.some(isMe)) {
      introduce(client, chat).catch((err) => log.error({ err }, 'Intro failed'))
      return
    }
    // Mention people the way the group addresses them (LID in LID groups).
    const others = participants.filter((p) => !isMe(p)).map((p) => p.jid ?? p.lidJid ?? p.phoneJid).filter((j): j is string => Boolean(j))
    if (!others.length) return
    const settings = getSettings(chat)
    const kind = event.action === 'add' && settings.welcome ? 'welcome' : event.action === 'remove' && settings.goodbye ? 'goodbye' : undefined
    if (!kind) return
    void (async () => {
      const names = others.map((j) => `@${userPart(j)}`).join(' ')
      const text = await greeting(kind, names, kind === 'welcome' ? settings.welcomeText : settings.goodbyeText, await groupName(client, chat))
      await sendHuman(client, chat, text, { immediate: true, mentions: others })
    })().catch((err) => log.error({ err }, 'Greeting failed'))
  })

  client.on('connection', (event) => {
    if (event.status === 'open') void resolveConfiguredLids(client)
  })

  startSchedulers(client)
  startMemoryWorker()
  // Facts and archive items saved before embeddings worked (or after a model change) get indexed gradually.
  setInterval(() => {
    void backfillItemVectors().catch(() => undefined)
    void backfillMemoryVectors().catch(() => undefined)
  }, 10 * 60_000)

  const shutdown = async () => {
    log.info('Shutting down')
    await client.disconnect().catch(() => undefined)
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  // A stray rejection in a timer must not take the whole bot down.
  process.on('unhandledRejection', (err) => log.error({ err }, 'Unhandled promise rejection'))

  await client.connect()
}

main().catch((err) => {
  log.fatal({ err }, 'Fatal error')
  process.exit(1)
})
