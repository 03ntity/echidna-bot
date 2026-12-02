import type { WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { log } from '../logger'
import { cleanup } from './bin'
import { synthesizeVoiceNote } from './tts'

/** Media replies. Each helper quotes the triggering message when given one. */

type Quote = WaIncomingMessageEvent | undefined

async function typing(client: WaClient, chat: string, state: 'composing' | 'recording'): Promise<void> {
  await client.presence.sendChatstate(chat, { state: 'composing', media: state === 'recording' ? 'audio' : undefined }).catch(() => undefined)
}

export async function sendSticker(client: WaClient, chat: string, webp: Uint8Array, quote?: Quote): Promise<void> {
  await client.message.send(chat, { type: 'sticker', media: webp, mimetype: 'image/webp' }, { quote })
}

export async function sendImage(client: WaClient, chat: string, media: string | Uint8Array, mimetype: string, caption?: string, quote?: Quote): Promise<void> {
  await client.message.send(chat, { type: 'image', media, mimetype, caption }, { quote })
}

export async function sendVideo(client: WaClient, chat: string, file: string, caption?: string, quote?: Quote, gif = false): Promise<void> {
  await client.message.send(chat, { type: 'video', media: file, mimetype: 'video/mp4', caption, gifPlayback: gif }, { quote })
}

export async function sendAudioFile(client: WaClient, chat: string, file: string, mimetype: string, quote?: Quote): Promise<void> {
  await client.message.send(chat, { type: 'audio', media: file, mimetype }, { quote })
}

/** Speaks `text` as a voice note. Returns false when TTS is unavailable so the caller can fall back to text. */
export async function sendVoiceNote(client: WaClient, chat: string, text: string, quote?: Quote): Promise<boolean> {
  await typing(client, chat, 'recording')
  const ogg = await synthesizeVoiceNote(text)
  if (!ogg) return false
  try {
    await client.message.send(chat, { type: 'audio', media: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quote })
    return true
  } catch (err) {
    log.warn({ err }, 'Voice note send failed')
    return false
  } finally {
    await client.presence.sendChatstate(chat, { state: 'paused' }).catch(() => undefined)
    await cleanup(ogg)
  }
}
