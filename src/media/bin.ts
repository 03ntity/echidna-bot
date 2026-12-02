import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import { config } from '../config'

/** Binary locations: env override, else the bundled static builds. */
export const FFMPEG = process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string | null) || 'ffmpeg'
export const FFPROBE = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'

const execFileAsync = promisify(execFile)

export function run(bin: string, args: string[], timeoutMs = 120_000): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
}

export function ffmpeg(args: string[], timeoutMs?: number) {
  return run(FFMPEG, ['-y', '-loglevel', 'error', ...args], timeoutMs)
}

export async function tempFile(ext: string): Promise<string> {
  await fs.mkdir(config.paths.tmp, { recursive: true })
  return path.join(config.paths.tmp, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`)
}

export async function cleanup(...files: Array<string | undefined>): Promise<void> {
  await Promise.all(files.filter(Boolean).map((f) => fs.rm(f!, { force: true, recursive: true })))
}

export interface Probe {
  duration: number
  hasVideo: boolean
  hasAudio: boolean
  width?: number
  height?: number
}

export async function probe(file: string): Promise<Probe> {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file], 20_000)
  const data = JSON.parse(stdout || '{}') as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number }> }
  const streams = data.streams ?? []
  const video = streams.find((s) => s.codec_type === 'video')
  return {
    duration: Number(data.format?.duration) || 0,
    hasVideo: Boolean(video),
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    width: video?.width,
    height: video?.height,
  }
}
