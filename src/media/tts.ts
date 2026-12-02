import fs from 'node:fs/promises'
import OpenAI from 'openai'
import { config } from '../config'
import { log } from '../logger'
import { cleanup, ffmpeg, run, tempFile } from './bin'

/**
 * Text-to-speech for voice-note replies.
 *   openai: any OpenAI-compatible /audio/speech endpoint (TTS_MODEL + TTS_VOICE)
 *   edge:   the free `edge-tts` CLI (pip install edge-tts), voice e.g. id-ID-GadisNeural
 * Output is converted to OGG/Opus so WhatsApp shows it as a voice note.
 */

const speech = config.tts.provider === 'openai' && config.tts.model
  ? new OpenAI({ baseURL: config.tts.baseURL, apiKey: config.tts.apiKey || 'not-needed', timeout: 60_000, maxRetries: 1 })
  : undefined

const EDGE = process.env.EDGE_TTS_PATH || 'edge-tts'
let edgeAvailable: boolean | undefined

export async function ttsEnabled(): Promise<boolean> {
  if (config.tts.provider === 'openai') return Boolean(speech)
  if (edgeAvailable === undefined) {
    edgeAvailable = await run(EDGE, ['--help'], 15_000).then(() => true, () => false)
    if (!edgeAvailable) log.warn('edge-tts not found; voice replies are off (pip install edge-tts or set EDGE_TTS_PATH)')
  }
  return edgeAvailable
}

/** Strips what should not be read aloud: emoji, URLs, the silence token, list numbering. */
export function speakableText(text: string): string {
  return text
    .replace(/\[NO_REPLY\]/gi, '')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/[\p{Extended_Pictographic}️‍]/gu, '')
    .replace(/^\s*\d+[.)]\s*/gm, '')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** Synthesizes speech to an OGG/Opus file. Returns its path, or undefined when TTS is off or fails. */
export async function synthesizeVoiceNote(text: string): Promise<string | undefined> {
  const clean = speakableText(text).slice(0, config.tts.maxChars)
  if (!clean || !(await ttsEnabled())) return undefined
  const mp3 = await tempFile('.mp3')
  const ogg = await tempFile('.ogg')
  try {
    if (config.tts.provider === 'openai') {
      const res = await speech!.audio.speech.create({ model: config.tts.model, voice: (config.tts.voice || 'alloy') as 'alloy', input: clean, response_format: 'mp3' })
      await fs.writeFile(mp3, Buffer.from(await res.arrayBuffer()))
    } else {
      await run(EDGE, ['--voice', config.tts.voice || 'id-ID-GadisNeural', '--text', clean, '--write-media', mp3], 60_000)
    }
    await ffmpeg(['-i', mp3, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', ogg])
    return ogg
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Text-to-speech failed')
    await cleanup(ogg)
    return undefined
  } finally {
    await cleanup(mp3)
  }
}
