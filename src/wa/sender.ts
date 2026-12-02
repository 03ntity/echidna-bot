import type { WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { log } from '../logger'

/**
 * Sends replies the way a person types them: a short read delay, a typing
 * indicator sized to the text, and long replies split into several bubbles.
 * Sends are serialized per chat so bubbles never interleave.
 */

const queues = new Map<string, Promise<unknown>>()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const rand = (min: number, max: number) => min + Math.random() * (max - min)

/** One bubble per non-empty line; blank-line-separated blocks stay together for lists. */
export function splitBubbles(text: string): string[] {
  const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)
  const bubbles: string[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const looksLikeList = lines.length > 1 && lines.slice(1).some((l) => /^\s*(\d+[.)]|[-•])\s/.test(l) || /^\s{2,}\S/.test(l))
    if (looksLikeList || block.length > 300) bubbles.push(block)
    else bubbles.push(...lines.map((l) => l.trim()).filter(Boolean))
  }
  return bubbles.slice(0, 8)
}

function typingMs(text: string): number {
  // ~6 characters per second with jitter, clamped so long lists don't stall forever.
  return Math.min(9_000, Math.max(700, (text.length / 6) * 1000 * rand(0.8, 1.2)))
}

interface HumanSendOptions {
  quote?: WaIncomingMessageEvent
  mentions?: string[]
  /** Skip the initial "reading" pause (e.g. for scheduled digests). */
  immediate?: boolean
}

export function sendHuman(client: WaClient, chat: string, text: string, opts: HumanSendOptions = {}): Promise<void> {
  const previous = queues.get(chat) ?? Promise.resolve()
  const next = previous.then(() => doSend(client, chat, text, opts)).catch((err) => log.error({ err, chat }, 'Send failed'))
  queues.set(chat, next)
  return next
}

/** Rejects after `ms` so one stuck network call can never block a chat's send queue. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/** Typing indicators are cosmetic: never wait long for them and never fail a send because of them. */
async function chatstate(client: WaClient, chat: string, state: 'composing' | 'paused'): Promise<void> {
  await withTimeout(client.presence.sendChatstate(chat, { state }), 3_000, 'chatstate').catch((err) =>
    log.debug({ chat, err: (err as Error).message }, 'Chatstate not sent'),
  )
}

async function doSend(client: WaClient, chat: string, text: string, opts: HumanSendOptions): Promise<void> {
  const bubbles = splitBubbles(text)
  if (!bubbles.length) return

  if (!opts.immediate) {
    // A short "reading" pause before typing starts.
    await sleep(rand(1_500, 4_000))
  }

  const started = Date.now()
  for (const [i, bubble] of bubbles.entries()) {
    await chatstate(client, chat, 'composing')
    await sleep(typingMs(bubble))
    await withTimeout(
      client.message.send(
        chat,
        { type: 'text', text: bubble },
        {
          quote: i === 0 ? opts.quote : undefined,
          mentions: opts.mentions?.filter((jid) => bubble.includes(`@${jid.split('@')[0]}`)),
        },
      ),
      45_000,
      'message send',
    )
    if (i < bubbles.length - 1) await sleep(rand(400, 1_500))
  }
  await chatstate(client, chat, 'paused')
  log.info({ chat, bubbles: bubbles.length, ms: Date.now() - started }, 'Reply sent')
}

export async function react(client: WaClient, event: WaIncomingMessageEvent, emoji: string): Promise<void> {
  await sleep(rand(800, 3_000))
  await client.message.send(event.key.remoteJid, { type: 'reaction', emoji, target: event }).catch((err) => log.warn({ err }, 'React failed'))
}
