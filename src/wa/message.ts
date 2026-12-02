import { getContentType, type Proto, type WaIncomingMessageEvent } from 'zapo-js'

/** Unwraps containers (ephemeral, view-once, doc-with-caption) to the real payload. */
export function unwrap(message: Proto.IMessage | null | undefined): Proto.IMessage | undefined {
  let m = message ?? undefined
  for (let i = 0; i < 4 && m; i++) {
    const inner =
      m.ephemeralMessage?.message ??
      m.viewOnceMessage?.message ??
      m.viewOnceMessageV2?.message ??
      m.documentWithCaptionMessage?.message
    if (!inner) break
    m = inner
  }
  return m
}

export function extractText(message: Proto.IMessage | undefined): string | undefined {
  if (!message) return undefined
  return (
    message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.documentMessage?.caption ??
    undefined
  ) || undefined
}

export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker'

export interface MediaInfo {
  kind: MediaKind
  mimetype: string
  fileName?: string
  sizeBytes?: number
}

export function mediaInfo(message: Proto.IMessage | undefined): MediaInfo | undefined {
  if (!message) return undefined
  const size = (v: unknown) => (v == null ? undefined : Number(v))
  if (message.imageMessage)
    return { kind: 'image', mimetype: message.imageMessage.mimetype || 'image/jpeg', sizeBytes: size(message.imageMessage.fileLength) }
  if (message.videoMessage)
    return { kind: 'video', mimetype: message.videoMessage.mimetype || 'video/mp4', sizeBytes: size(message.videoMessage.fileLength) }
  if (message.audioMessage)
    return { kind: 'audio', mimetype: message.audioMessage.mimetype || 'audio/ogg', sizeBytes: size(message.audioMessage.fileLength) }
  if (message.documentMessage)
    return {
      kind: 'document',
      mimetype: message.documentMessage.mimetype || 'application/octet-stream',
      fileName: message.documentMessage.fileName || message.documentMessage.title || undefined,
      sizeBytes: size(message.documentMessage.fileLength),
    }
  if (message.stickerMessage) return { kind: 'sticker', mimetype: message.stickerMessage.mimetype || 'image/webp' }
  return undefined
}

/** contextInfo of whichever submessage carries it (quote + mentions live here). */
function contextInfo(message: Proto.IMessage | undefined): Proto.IContextInfo | undefined {
  if (!message) return undefined
  return (
    message.extendedTextMessage?.contextInfo ??
    message.imageMessage?.contextInfo ??
    message.videoMessage?.contextInfo ??
    message.documentMessage?.contextInfo ??
    message.audioMessage?.contextInfo ??
    message.stickerMessage?.contextInfo ??
    undefined
  )
}

export function mentionedJids(message: Proto.IMessage | undefined): string[] {
  return (contextInfo(message)?.mentionedJid ?? []).filter(Boolean) as string[]
}

export interface QuotedRef {
  id: string
  participant?: string
  message?: Proto.IMessage
}

export function quotedRef(message: Proto.IMessage | undefined): QuotedRef | undefined {
  const ctx = contextInfo(message)
  if (!ctx?.stanzaId) return undefined
  return {
    id: ctx.stanzaId,
    participant: ctx.participant ?? undefined,
    message: unwrap(ctx.quotedMessage) ?? undefined,
  }
}

export function messageKind(message: Proto.IMessage | undefined): string {
  const type = getContentType(message ?? undefined)
  return type ? String(type).replace(/Message$/, '') : 'unknown'
}

export function senderOf(event: WaIncomingMessageEvent): string {
  return event.key.participant ?? event.key.remoteJid ?? 'unknown'
}

/**
 * One stable id per person. WhatsApp addresses the same account by phone
 * number in some places and by LID in others; the phone number wins when
 * either form is known, so memory, reminders and notes never split a person.
 */
export function personId(jid?: string | null, alt?: string | null): string {
  const phone = [jid, alt].find((j) => j?.endsWith('@s.whatsapp.net'))
  return userPart(phone ?? jid ?? alt)
}

/** The person id of whoever sent an incoming message. */
export function senderPersonId(event: WaIncomingMessageEvent): string {
  return event.key.fromMe ? 'me' : personId(senderOf(event), event.key.participantAlt ?? (event.key.isGroup ? undefined : event.key.remoteJidAlt))
}

/** Bare user part of a JID: "62812...:3@s.whatsapp.net" -> "62812...". */
export function userPart(jid: string | undefined | null): string {
  return (jid ?? '').split('@')[0]!.split(':')[0]!
}
