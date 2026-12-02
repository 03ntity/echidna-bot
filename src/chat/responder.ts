import type { Proto, WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { converse, describeError, hasImages, textPart, userContent, type ChatMessage, type Part } from '../ai/llm'
import { getMode, NO_REPLY, personaSystem, sanitizeReply, styleExamplesFor, takeReaction, turnContext } from '../ai/persona'
import { tools, type ToolContext } from '../ai/tools'
import { mediaEvidence } from '../analyze/media'
import { fetchUrlEvidence } from '../analyze/url'
import { extractUrls } from '../analyze/urls'
import { config } from '../config'
import { getMessage, memberNames, recentMessages, type StoredMessage } from '../db'
import { ASKS_FOR_ARCHIVE, searchArchive } from '../memory/archive'
import { formatMemories, recall } from '../memory/store'
import { selfIds } from '../wa/client'
import { react } from '../wa/sender'
import { log } from '../logger'
import { groupMeta, isBotAdmin, isGroupAdmin, personOf } from '../wa/groups'
import { extractText, mediaInfo, mentionedJids, personId, quotedRef, unwrap, userPart } from '../wa/message'
import { itemsForPrompt } from './format'

// ---------- limits ----------

const hits = new Map<string, number[]>()

function allow(key: string, perMinute: number): boolean {
  const now = Date.now()
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= perMinute) return false
  recent.push(now)
  hits.set(key, recent)
  return true
}

// ---------- media memory ----------

/** Media the bot looked at recently, so follow-up questions don't need a re-send. */
const mediaMemory = new Map<string, { parts: Part[]; sender: string; at: number }>()
const MEDIA_TTL_MS = 20 * 60 * 1000

function rememberMedia(chat: string, sender: string, parts: Part[]): void {
  mediaMemory.set(chat, { parts, sender, at: Date.now() })
}

function recallMedia(chat: string, sender: string): Part[] | undefined {
  const m = mediaMemory.get(chat)
  if (!m || Date.now() - m.at > MEDIA_TTL_MS) return undefined
  return m.sender === sender ? m.parts : undefined
}

// ---------- context ----------

// ---------- recent media ----------

/**
 * Media people sent recently, per chat, so "gambar apa ini?" works even when
 * the question does not reply to the picture. Kept in RAM for 15 minutes.
 */
const recentMedia = new Map<string, Array<{ event: WaIncomingMessageEvent; at: number }>>()
const RECENT_MEDIA_MS = 15 * 60 * 1000

export function noteMedia(event: WaIncomingMessageEvent): void {
  const chat = event.key.remoteJid
  const list = (recentMedia.get(chat) ?? []).filter((m) => Date.now() - m.at < RECENT_MEDIA_MS)
  list.push({ event, at: Date.now() })
  recentMedia.set(chat, list.slice(-5))
}

function latestMedia(chat: string, excludeId: string): WaIncomingMessageEvent | undefined {
  const list = (recentMedia.get(chat) ?? []).filter((m) => Date.now() - m.at < RECENT_MEDIA_MS && m.event.key.id !== excludeId)
  return list.at(-1)?.event
}

const ASKS_ABOUT_MEDIA = /\b(gambar|foto|poto|pic|pict|picture|video|vid|stiker|sticker|meme|ss|screenshot|apa ini|ini apa|itu apa|apa itu)\b/i

/** "Rina sent a photo with caption: ..." so the model knows who sent it and what they wrote. */
function mediaHeader(sender: string | undefined, message: Proto.IMessage, names: Map<string, string>): string {
  const who = sender ? names.get(userPart(sender)) ?? userPart(sender) : 'someone'
  const kind = mediaInfo(message)?.kind ?? 'media'
  const caption = extractText(message)
  return `${who} sent this ${kind}${caption ? ` with the caption: "${caption}"` : ' (no caption)'}:`
}

/** Links and media in the message itself, the one it replies to, or (when asked about) the latest one in the chat. */
async function evidenceFor(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined, text: string): Promise<Part[]> {
  const parts: Part[] = []
  const chat = event.key.remoteJid
  const names = memberNames(chat)
  const quoted = quotedRef(message)
  const urls = [...extractUrls(text), ...extractUrls(extractText(quoted?.message))].slice(0, 2)
  for (const url of urls) parts.push(...(await fetchUrlEvidence(url)).blocks)

  const own = message && (message.imageMessage || message.videoMessage || message.documentMessage || message.stickerMessage) ? message : undefined
  if (own) {
    const m = await mediaEvidence(client, event, own)
    if (m) parts.push(...m.blocks)
  } else if (quoted) {
    // What they are replying to: who wrote it and what it says, plus the media itself if any.
    const fromBot = quoted.participant ? selfIds(client).has(userPart(quoted.participant)) : false
    const who = fromBot ? `you (${config.bot.name})` : quoted.participant ? names.get(userPart(quoted.participant)) ?? userPart(quoted.participant) : 'someone'
    const qMsg = quoted.message
    const qMedia = qMsg ? mediaInfo(qMsg) : undefined
    if (qMsg && qMedia) {
      parts.push(textPart(`They are replying to this message — ${mediaHeader(quoted.participant, qMsg, names).replace(/^\S+/, who)}`))
      const m = await mediaEvidence(client, qMsg, qMsg)
      if (m) parts.push(...m.blocks)
      log.info({ chat, quotedFrom: who, kind: qMedia.kind, gotMedia: Boolean(m?.blocks.some((b) => b.type === 'image')) }, 'Reply to media')
    } else {
      const quotedText = extractText(qMsg) ?? getMessage(chat, quoted.id)?.text ?? '(message not available)'
      parts.push(textPart(`They are replying to this message from ${who}: "${quotedText.slice(0, 2000)}"`))
    }
  } else if (!urls.length && ASKS_ABOUT_MEDIA.test(text)) {
    const recent = latestMedia(chat, event.key.id)
    const recentMsg = recent && unwrap(recent.message)
    if (recent && recentMsg) {
      const m = await mediaEvidence(client, recent, recentMsg)
      if (m) parts.push(textPart(`The most recent media in this chat (they did not reply to it, so it is probably what they mean): ${mediaHeader(recent.key.participant ?? recent.key.remoteJid, recentMsg, names)}`), ...m.blocks)
    }
  }
  return parts
}

/**
 * Recent chat as conversation turns: the bot's own messages become assistant
 * turns, everyone else's user turns (with names in groups).
 */
/**
 * WhatsApp writes mentions as "@<number or LID>". Turn them into names the
 * model understands: the bot's own id becomes "@<bot name>", known members
 * become "@<their name>".
 */
function mentionReadable(client: WaClient, chat: string): (text: string) => string {
  const me = selfIds(client)
  const names = memberNames(chat)
  return (text) =>
    text.replace(/@(\d{6,})/g, (whole, id: string) => (me.has(id) ? `@${config.bot.name}` : names.get(id) ? `@${names.get(id)}` : whole))
}

function historyTurns(history: StoredMessage[], isGroup: boolean, readable: (t: string) => string): ChatMessage[] {
  const turns: ChatMessage[] = []
  for (const m of history) {
    const content = readable(m.text ?? `<${m.kind}>`)
    if (m.from_me) {
      const last = turns.at(-1)
      if (last?.role === 'assistant' && typeof last.content === 'string') last.content += `\n${content}`
      else turns.push({ role: 'assistant', content })
    } else {
      const line = isGroup ? `[${m.sender_name ?? 'someone'}]: ${content}` : content
      const last = turns.at(-1)
      if (last?.role === 'user' && typeof last.content === 'string') last.content += `\n${line}`
      else turns.push({ role: 'user', content: line })
    }
  }
  while (turns[0]?.role === 'assistant') turns.shift()
  return turns
}

function clampText(text: string, max = 20_000): string {
  if (text.length <= max) return text
  const marker = '\n\n[... middle of the message cut, too long ...]\n\n'
  const head = Math.floor((max - marker.length) * 0.7)
  return text.slice(0, head) + marker + text.slice(-(max - marker.length - head))
}

// ---------- main ----------

export interface RespondInput {
  client: WaClient
  event: WaIncomingMessageEvent
  message: Proto.IMessage | undefined
  text: string
  isGroup: boolean
  sender: string
  senderName: string
  /** Extra instruction for this turn (used by commands such as /analisis). */
  instruction?: string
}

/** Per-person reply queue: one reply at a time, and a burst of messages gets one answer. */
const personQueues = new Map<string, Promise<void>>()
const latestFrom = new Map<string, string>()

/**
 * Produces the bot's reply to a message addressed to it, or undefined when it
 * decides to stay silent ([NO_REPLY]), is rate-limited, superseded by a newer
 * message from the same person, or fails.
 */
export async function respond(input: RespondInput): Promise<string | undefined> {
  const { client, event, message, isGroup, sender, senderName } = input
  const chat = event.key.remoteJid
  const senderAlt = event.key.participantAlt ?? (isGroup ? undefined : event.key.remoteJidAlt)
  const person = personId(sender, senderAlt)
  const queueKey = `${chat}|${person}`

  // Wait for this person's previous reply in this chat instead of dropping the message.
  latestFrom.set(queueKey, event.key.id)
  const previous = personQueues.get(queueKey) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>((r) => (release = r))
  personQueues.set(queueKey, previous.then(() => mine))
  await previous

  try {
    // A newer message from them arrived meanwhile: that one answers, with this one in its history.
    if (latestFrom.get(queueKey) !== event.key.id) return undefined
    if (!allow(`u:${person}`, config.limits_chat.perUserPerMinute) || !allow(`c:${chat}`, config.limits_chat.perChatPerMinute)) {
      log.info({ chat, person }, 'Rate limited')
      return undefined
    }

    const mode = getMode(person, userPart(sender), userPart(senderAlt))
    const [meta, botAdmin, senderAdmin] = isGroup
      ? await Promise.all([groupMeta(client, chat), isBotAdmin(client, chat), isGroupAdmin(client, chat, sender, event.key.participantAlt)])
      : [undefined, false, false]

    const newEvidence = await evidenceFor(client, event, message, input.text)
    if (newEvidence.length) rememberMedia(chat, person, newEvidence)
    const evidence = newEvidence.length ? newEvidence : recallMedia(chat, person) ?? []

    // History up to (not including) the message being answered.
    const ts = event.timestampSeconds ?? Math.floor(Date.now() / 1000)
    const history = recentMessages(chat, isGroup ? 20 : 30).filter((m) => m.id !== event.key.id && m.ts <= ts)
    const archive = isGroup && ASKS_FOR_ARCHIVE.test(input.text) ? await searchArchive(chat, input.text, 5) : []

    // Long-term memory about the sender, plus whoever they mention or reply to in a group.
    const memoryBlocks: string[] = []
    if (config.memory.enabled) {
      const about = await recall({ subject: person, chat, isGroup, query: input.text, limit: 12 })
      if (about.length) memoryBlocks.push(`<memory about="${senderName}">\n${formatMemories(about)}\n</memory>`)
      if (isGroup) {
        const me = selfIds(client)
        const targets = [...mentionedJids(message), quotedRef(message)?.participant].filter((j): j is string => Boolean(j) && !me.has(userPart(j)))
        const others = [...new Set(await Promise.all(targets.map((j) => personOf(client, chat, j))))].filter((id) => id !== person).slice(0, 2)
        for (const id of others) {
          const facts = await recall({ subject: id, chat, isGroup, query: input.text, limit: 5 })
          if (facts.length) memoryBlocks.push(`<memory about="${facts[0]!.subject_name ?? id}">\n${formatMemories(facts)}\n</memory>`)
        }
      }
      if (memoryBlocks.length) {
        memoryBlocks.push(
          'What you remember from earlier chats. Use it naturally, like a friend who remembers (bring things up when relevant, ask how something went). Never list it, quote ids, or mention having a memory or database. If a fact looks outdated, ask casually instead of asserting it.',
        )
      }
    }

    const contextBlocks = [
      styleExamplesFor(input.text, mode),
      ...memoryBlocks,
      archive.length ? `<archive>\n${itemsForPrompt(archive)}\n</archive>` : '',
      input.instruction ? `<task>\n${input.instruction}\n</task>` : '',
      evidence.length && !newEvidence.length ? 'The media below is what you looked at a few minutes ago in this chat.' : '',
      isGroup
        ? `The latest message, from ${senderName}, is directed at YOU (they mentioned you as @${config.bot.name} or replied to you). Answer it as yourself: if they welcome you, respond to being welcomed; if they ask you to introduce yourself, introduce yourself. Don't act as the host speaking to someone else.`
        : '',
    ].filter(Boolean)

    const readable = mentionReadable(client, chat)
    const body = readable(clampText(input.text)) || '(no text)'
    const current = isGroup ? `[${senderName}]: ${body}` : body
    const turns = historyTurns(history, isGroup, readable)
    // Strict chat templates reject two user turns in a row: fold unanswered earlier lines into this turn.
    const lastTurn = turns.at(-1)
    const carried = lastTurn?.role === 'user' && typeof lastTurn.content === 'string' ? (turns.pop(), `${lastTurn.content}\n`) : ''
    const messages: ChatMessage[] = [
      { role: 'system', content: personaSystem() },
      { role: 'system', content: turnContext({ mode, isGroup, groupName: meta?.subject, botIsAdmin: botAdmin, senderName, senderIsAdmin: senderAdmin }) },
      ...(contextBlocks.length ? [{ role: 'system' as const, content: contextBlocks.join('\n\n') }] : []),
      ...turns,
      { role: 'user', content: userContent([textPart(carried + current), ...evidence]) },
    ]

    const ctx: ToolContext = { client, event, chat, isGroup, sender, senderAlt, senderName, person }
    const { text, toolsUsed } = await converse({
      messages,
      tools,
      ctx,
      hasImages: hasImages(evidence),
      maxTokens: 2000,
      onToolCall: (name, args) => log.info({ chat, tool: name, args }, 'Tool call'),
    })
    if (toolsUsed.length) log.debug({ toolsUsed }, 'Tools used')

    const reaction = takeReaction(text)
    if (reaction.emoji) {
      log.info({ chat, emoji: reaction.emoji }, 'Reacting')
      void react(client, event, reaction.emoji)
    }
    const cleaned = reaction.text.replace(/\[NO_REPLY\]/gi, '').trim()
    // '' = chose to stay silent (maybe with a reaction); undefined = could not answer.
    if (!cleaned || reaction.text.toUpperCase() === NO_REPLY) return ''
    return sanitizeReply(cleaned)
  } catch (err) {
    const reason = describeError(err)
    return reason === 'rate_limited' ? 'bentar ya lagi rame bgt, coba lagi nanti 😭' : undefined
  } finally {
    release()
    if (personQueues.get(queueKey) && latestFrom.get(queueKey) === event.key.id) latestFrom.delete(queueKey)
  }
}
