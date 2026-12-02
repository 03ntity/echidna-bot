import fs from 'node:fs'
import OpenAI from 'openai'
import { config } from '../config'
import { log } from '../logger'
import { cleanup, ffmpeg } from '../media/bin'

/**
 * Speech-to-text through any OpenAI-compatible /audio/transcriptions endpoint
 * (OpenAI whisper-1 / gpt-4o-transcribe, Groq whisper-large-v3, a local
 * faster-whisper server...). Disabled when STT_MODEL is empty.
 */

const stt = config.stt.model
  ? new OpenAI({ baseURL: config.stt.baseURL, apiKey: config.stt.apiKey || 'not-needed', timeout: 120_000, maxRetries: 1 })
  : undefined

export const sttEnabled = Boolean(stt)

const MAX_SECONDS = 10 * 60

/** Converts any audio/video file to a small mono mp3, capped in length. */
async function toMp3(input: string, output: string): Promise<boolean> {
  try {
    await ffmpeg(['-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-t', String(MAX_SECONDS), output])
    return fs.existsSync(output) && fs.statSync(output).size > 0
  } catch {
    // A video without an audio track ends up here.
    return false
  }
}

/** Transcribes an audio or video file on disk. Returns undefined when disabled, silent or failing. */
export async function transcribeFile(file: string): Promise<string | undefined> {
  if (!stt) return undefined
  const mp3 = `${file}.stt.mp3`
  try {
    if (!(await toMp3(file, mp3))) return undefined
    const res = await stt.audio.transcriptions.create({
      file: fs.createReadStream(mp3),
      model: config.stt.model,
      language: config.stt.language || undefined,
    })
    return res.text?.trim() || undefined
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Transcription failed')
    return undefined
  } finally {
    await cleanup(mp3)
  }
}
