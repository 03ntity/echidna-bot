import fs from 'node:fs/promises'
import type { Proto, WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { config } from '../config'
import { log } from '../logger'
import { imagePart, textPart, type Part } from '../ai/llm'
import sharp from 'sharp'
import { cleanup, ffmpeg, probe, tempFile } from '../media/bin'
import { mediaInfo, type MediaInfo } from '../wa/message'
import { pdfParts } from './pdf'
import { sttEnabled, transcribeFile } from './transcribe'

export interface MediaEvidence {
  info: MediaInfo
  blocks: Part[]
}

export type MediaSource = WaIncomingMessageEvent | Proto.IMessage

/** Downloads a WhatsApp media message and turns it into LLM content parts. */
export async function mediaEvidence(client: WaClient, source: MediaSource, message: Proto.IMessage): Promise<MediaEvidence | undefined> {
  const info = mediaInfo(message)
  if (!info) return undefined
  if (info.sizeBytes && info.sizeBytes > config.limits.maxMediaBytes) {
    return { info, blocks: [textPart(`A ${info.kind} of ${(info.sizeBytes / 1e6).toFixed(1)} MB was shared; too large to open.`)] }
  }
  // Without a vision model there is nothing to look at; skip the download (video audio is still useful).
  if (!config.llm.vision && (info.kind === 'image' || info.kind === 'sticker')) {
    return { info, blocks: [textPart(`A ${info.kind} was shared (the configured model cannot see images).`)] }
  }

  try {
    switch (info.kind) {
      case 'image':
      case 'sticker': {
        const bytes = await client.message.downloadBytes(source, { maxBytes: config.limits.maxMediaBytes })
        const png = info.kind === 'sticker' ? await toPng(bytes) : bytes
        return { info, blocks: [textPart(`Shared ${info.kind}:`), imagePart(png, info.kind === 'sticker' ? 'image/png' : info.mimetype)] }
      }
      case 'video': {
        const file = await tempFile('.mp4')
        try {
          await client.message.downloadToFile(source, file, { maxBytes: config.limits.maxMediaBytes })
          return { info, blocks: await videoFileParts(file, 'Shared video') }
        } finally {
          await cleanup(file)
        }
      }
      case 'document':
        return { info, blocks: await documentParts(client, source, info) }
      case 'audio':
        return { info, blocks: await audioParts(client, source) }
    }
  } catch (err) {
    log.warn({ err, kind: info.kind }, 'Media download/analysis failed')
    return { info, blocks: [textPart(`A ${info.kind} was shared but could not be downloaded.`)] }
  }
}

/** First frame of a (possibly animated) WebP sticker as PNG. sharp decodes animated WebP; the bundled ffmpeg cannot. */
async function toPng(bytes: Uint8Array): Promise<Uint8Array> {
  return sharp(Buffer.from(bytes), { animated: false }).png().toBuffer()
}

/** Samples evenly spaced frames (and the audio transcript) from a video file so the model can "watch" it. */
export async function videoFileParts(file: string, label: string): Promise<Part[]> {
  const frames: string[] = []
  try {
    const info = await probe(file).catch(() => undefined)
    const duration = info?.duration ?? 0
    const transcript = info?.hasAudio === false ? undefined : await transcribeFile(file)
    const parts: Part[] = [
      textPart(
        `${label} (${duration ? duration.toFixed(0) + 's' : 'unknown length'}).` +
          (transcript ? `\nAudio transcript: "${transcript.slice(0, 3000)}"` : sttEnabled ? '\n(No speech in the audio.)' : '\n(Audio is not available.)'),
      ),
    ]
    if (!config.llm.vision) return parts
    const count = config.limits.videoFrames
    const stamps = duration > 0 ? Array.from({ length: count }, (_, i) => ((i + 0.5) * duration) / count) : [0]
    parts[0] = textPart(`${(parts[0] as { text: string }).text}\n${stamps.length} frames sampled in order:`)
    for (const t of stamps) {
      const out = await tempFile('.jpg')
      frames.push(out)
      await ffmpeg(['-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-vf', 'scale=768:-2', '-q:v', '4', out]).catch(() => undefined)
      const bytes = await fs.readFile(out).catch(() => undefined)
      if (bytes?.length) parts.push(textPart(`t=${t.toFixed(1)}s`), imagePart(bytes, 'image/jpeg'))
    }
    return parts
  } finally {
    await cleanup(...frames)
  }
}

/** Voice notes and audio files: transcribed when STT is configured. */
async function audioParts(client: WaClient, source: MediaSource): Promise<Part[]> {
  if (!sttEnabled) return [textPart('A voice note / audio file was shared (speech-to-text is not configured, so it was not heard).')]
  const file = await tempFile('.ogg')
  try {
    await client.message.downloadToFile(source, file, { maxBytes: config.limits.maxMediaBytes })
    const transcript = await transcribeFile(file)
    return [textPart(transcript ? `Voice note transcript: "${transcript.slice(0, 4000)}"` : 'A voice note was shared but no speech could be recognized.')]
  } finally {
    await cleanup(file)
  }
}

/** Just the transcript of a voice note, used as the message text in chats. */
export async function voiceNoteText(client: WaClient, source: MediaSource): Promise<string | undefined> {
  if (!sttEnabled) return undefined
  const file = await tempFile('.ogg')
  try {
    await client.message.downloadToFile(source, file, { maxBytes: config.limits.maxMediaBytes })
    return await transcribeFile(file)
  } catch (err) {
    log.warn({ err }, 'Voice note download failed')
    return undefined
  } finally {
    await cleanup(file)
  }
}

async function documentParts(client: WaClient, source: MediaSource, info: MediaInfo): Promise<Part[]> {
  const label = info.fileName ? `"${info.fileName}"` : 'a document'
  if (info.mimetype === 'application/pdf') {
    const bytes = await client.message.downloadBytes(source, { maxBytes: config.limits.maxMediaBytes })
    return pdfParts(bytes, `Shared PDF ${label}`)
  }
  if (info.mimetype.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(info.fileName ?? '')) {
    const bytes = await client.message.downloadBytes(source, { maxBytes: 512 * 1024 })
    return [textPart(`Shared text file ${label}:\n${Buffer.from(bytes).toString('utf8').slice(0, 20_000)}`)]
  }
  if (info.mimetype.startsWith('image/') && config.llm.vision) {
    const bytes = await client.message.downloadBytes(source, { maxBytes: config.limits.maxMediaBytes })
    return [textPart(`Shared image file ${label}:`), imagePart(bytes, info.mimetype)]
  }
  return [textPart(`Shared file ${label} (${info.mimetype}); its contents were not opened.`)]
}
