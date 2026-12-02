import fs from 'node:fs/promises'
import type { Proto, WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { safeFetch } from '../analyze/safeFetch'
import { extractUrls } from '../analyze/urls'
import { log } from '../logger'
import { mediaInfo, quotedRef } from '../wa/message'
import { cleanup, ffmpeg, tempFile } from './bin'
import { describeDownloadError, downloadMedia, isMediaUrl } from './downloader'
import { sendAudioFile, sendImage, sendSticker, sendVideo } from './send'
import { imageToSticker, stickerToMedia, videoToSticker, withStickerMeta } from './sticker'

/**
 * Media actions shared by slash commands and AI tools. Each returns a short
 * result text: for commands it is the reply, for tools it is the tool result.
 */

type Source = { kind: 'image' | 'video' | 'sticker'; file: string; mimetype: string }

/** Stickers only use the first seconds of a video; no need to pull huge files. */
const MAX_SOURCE_BYTES = 30 * 1024 * 1024

/** Finds the media to work on: the message itself, the quoted one, or a link in either. */
async function resolveSource(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined, text: string): Promise<Source | string> {
  const candidates: Array<[WaIncomingMessageEvent | Proto.IMessage, Proto.IMessage | undefined]> = [
    [event, message],
    [quotedRef(message)?.message ?? {}, quotedRef(message)?.message],
  ]
  for (const [src, msg] of candidates) {
    const info = mediaInfo(msg)
    if (!info || !['image', 'video', 'sticker', 'document'].includes(info.kind)) continue
    if (info.kind === 'document' && !/^(image|video)\//.test(info.mimetype)) continue
    const kind = info.kind === 'document' ? (info.mimetype.startsWith('video/') ? 'video' : 'image') : (info.kind as Source['kind'])
    if (info.sizeBytes && info.sizeBytes > MAX_SOURCE_BYTES) return 'filenya kegedean buat dijadiin stiker'
    const file = await tempFile(kind === 'video' ? '.mp4' : kind === 'sticker' ? '.webp' : '.img')
    try {
      await client.message.downloadToFile(src, file, { maxBytes: MAX_SOURCE_BYTES })
    } catch (err) {
      await cleanup(file) // a failed download can leave a partial file behind
      log.warn({ err: (err as Error).message }, 'Media download failed')
      return 'gagal ngambil filenya, coba kirim ulang'
    }
    return { kind, file, mimetype: info.mimetype }
  }

  const url = [...extractUrls(text), ...extractUrls(quotedRef(message)?.message?.conversation ?? quotedRef(message)?.message?.extendedTextMessage?.text ?? '')][0]
  if (url) {
    if (isMediaUrl(url)) {
      const res = await downloadMedia(url, { maxSeconds: 60, maxBytes: 30 * 1024 * 1024 })
      if ('error' in res) return describeDownloadError(res.error, res.limit)
      if (res.kind === 'audio') {
        await cleanup(res.file)
        return 'itu isinya audio doang'
      }
      return { kind: res.kind, file: res.file, mimetype: res.mimetype }
    }
    // Plain image link.
    try {
      const res = await safeFetch(url, { maxBytes: 10 * 1024 * 1024 })
      if (res.contentType.startsWith('image/') && !res.truncated) {
        const file = await tempFile('.img')
        await fs.writeFile(file, res.body)
        return { kind: 'image', file, mimetype: res.contentType }
      }
    } catch {
      // fall through
    }
    return 'linknya bukan gambar/video yg bisa kubuka'
  }
  return 'kirim atau reply gambar/video/stiker dulu ya'
}

export interface StickerOptions {
  top?: string
  bottom?: string
  pack?: string
  author?: string
}

export async function makeSticker(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined, text: string, opts: StickerOptions = {}): Promise<{ ok: boolean; text: string }> {
  const chat = event.key.remoteJid
  const src = await resolveSource(client, event, message, text)
  if (typeof src === 'string') return { ok: false, text: src }
  try {
    const meta = { pack: opts.pack, author: opts.author ?? event.pushName }
    const webp =
      src.kind === 'video' ? await videoToSticker(src.file, meta)
      : src.kind === 'sticker' ? await withStickerMeta(await fs.readFile(src.file), meta)
      : await imageToSticker(await fs.readFile(src.file), { ...meta, top: opts.top, bottom: opts.bottom })
    await sendSticker(client, chat, webp, event)
    return { ok: true, text: 'sticker sent' }
  } catch (err) {
    log.warn({ err }, 'Sticker failed')
    return { ok: false, text: 'gagal bikin stikernya 😭' }
  } finally {
    await cleanup(src.file)
  }
}

export async function stickerToImage(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined): Promise<{ ok: boolean; text: string }> {
  const quoted = quotedRef(message)?.message
  const target = message?.stickerMessage ? message : quoted?.stickerMessage ? quoted : undefined
  if (!target) return { ok: false, text: 'reply stikernya dulu' }
  const bytes = await client.message.downloadBytes(target === message ? event : target, { maxBytes: 2 * 1024 * 1024 })
  const out = await stickerToMedia(bytes)
  if (out.kind === 'image') await sendImage(client, event.key.remoteJid, out.data, 'image/png', undefined, event)
  else {
    try {
      await sendVideo(client, event.key.remoteJid, out.file, undefined, event, true)
    } finally {
      await cleanup(out.file)
    }
  }
  return { ok: true, text: 'image sent' }
}

export async function retagSticker(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined, pack: string, author: string): Promise<{ ok: boolean; text: string }> {
  const quoted = quotedRef(message)?.message
  if (!quoted?.stickerMessage) return { ok: false, text: 'reply stikernya dulu' }
  const bytes = await client.message.downloadBytes(quoted, { maxBytes: 2 * 1024 * 1024 })
  await sendSticker(client, event.key.remoteJid, await withStickerMeta(bytes, { pack, author }), event)
  return { ok: true, text: 'sticker sent' }
}

/** Downloads a social-media link and sends the file back into the chat. */
export async function downloadAndSend(client: WaClient, event: WaIncomingMessageEvent, url: string, audioOnly: boolean): Promise<{ ok: boolean; text: string }> {
  const res = await downloadMedia(url, { audioOnly })
  if ('error' in res) return { ok: false, text: describeDownloadError(res.error, res.limit) }
  const chat = event.key.remoteJid
  const caption = res.title ? res.title.slice(0, 200) : undefined
  try {
    if (res.kind === 'video') await sendVideo(client, chat, res.file, caption, event)
    else if (res.kind === 'audio') await sendAudioFile(client, chat, res.file, res.mimetype, event)
    else await sendImage(client, chat, res.file, res.mimetype, caption, event)
    return { ok: true, text: `sent ${res.kind}${res.title ? ` "${res.title}"` : ''}` }
  } catch (err) {
    log.warn({ err }, 'Sending downloaded media failed')
    return { ok: false, text: `udh kedownload tpi gagal dikirim, mungkin kegedean (${(res.sizeBytes / 1e6).toFixed(1)} MB)` }
  } finally {
    await cleanup(res.file)
  }
}


/** Biggest audio/video file the converters download. */
const MAX_CONVERT_BYTES = 40 * 1024 * 1024

/**
 * Converts the audio or video in the message (or the quoted one):
 * mp3 = audio file, vn = voice note (OGG/Opus), gif = silent looping video.
 */
export async function convertMedia(client: WaClient, event: WaIncomingMessageEvent, message: Proto.IMessage | undefined, to: 'mp3' | 'vn' | 'gif'): Promise<{ ok: boolean; text: string }> {
  const quoted = quotedRef(message)?.message
  const accepts = (m: Proto.IMessage | undefined) => {
    const info = mediaInfo(m)
    if (!info) return false
    if (to === 'gif') return info.kind === 'video' || (info.kind === 'document' && info.mimetype.startsWith('video/'))
    return info.kind === 'audio' || info.kind === 'video' || (info.kind === 'document' && /^(audio|video)\//.test(info.mimetype))
  }
  const own = accepts(message)
  const target = own ? message : accepts(quoted) ? quoted : undefined
  if (!target) return { ok: false, text: to === 'gif' ? 'reply videonya dulu' : 'reply audio/video/vn-nya dulu' }
  const size = mediaInfo(target)?.sizeBytes
  if (size && size > MAX_CONVERT_BYTES) return { ok: false, text: 'filenya kegedean (maks 40 MB)' }

  const input = await tempFile('.media')
  const output = await tempFile(to === 'mp3' ? '.mp3' : to === 'vn' ? '.ogg' : '.mp4')
  try {
    await client.message.downloadToFile(own ? event : target, input, { maxBytes: MAX_CONVERT_BYTES })
    const args =
      to === 'mp3'
        ? ['-i', input, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', output]
        : to === 'vn'
          ? ['-i', input, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '48k', '-application', 'voip', output]
          : ['-i', input, '-an', '-t', '30', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output]
    await ffmpeg(args, 180_000)
    const chat = event.key.remoteJid
    if (to === 'mp3') await sendAudioFile(client, chat, output, 'audio/mpeg', event)
    else if (to === 'vn') await client.message.send(chat, { type: 'audio', media: output, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quote: event })
    else await sendVideo(client, chat, output, undefined, event, true)
    return { ok: true, text: `${to} sent` }
  } catch (err) {
    log.warn({ err: (err as Error).message, to }, 'Media conversion failed')
    return { ok: false, text: 'gagal ngonversi, filenya rusak atau formatnya ga didukung' }
  } finally {
    await cleanup(input, output)
  }
}
