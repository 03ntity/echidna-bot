import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config'
import { log } from '../logger'
import { cleanup, ffmpeg, FFMPEG, run, tempFile } from './bin'

/**
 * Downloads videos/audio/images from social platforms with yt-dlp.
 * Only an allow-list of media hosts is ever passed to yt-dlp, so arbitrary
 * links (internal dashboards, redirectors) are never fetched by it.
 */

const MEDIA_HOSTS = [
  'tiktok.com', 'instagram.com', 'instagr.am', 'youtube.com', 'youtu.be', 'facebook.com', 'fb.watch',
  'twitter.com', 'x.com', 'threads.net', 'threads.com', 'snackvideo.com', 'douyin.com', 'capcut.com',
  'pinterest.com', 'pin.it', 'reddit.com', 'v.redd.it', 'soundcloud.com', 'vimeo.com', 'bilibili.tv',
]

export function isMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    const host = url.hostname.toLowerCase()
    return MEDIA_HOSTS.some((d) => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
let available: boolean | undefined

export async function downloaderAvailable(): Promise<boolean> {
  if (available !== undefined) return available
  try {
    await run(YTDLP, ['--version'], 15_000)
    available = true
  } catch {
    available = false
    log.warn('yt-dlp not found; social-media links are read from the page only (install yt-dlp or set YTDLP_PATH)')
  }
  return available
}

export interface Downloaded {
  file: string
  kind: 'video' | 'audio' | 'image'
  mimetype: string
  title?: string
  uploader?: string
  duration?: number
  sizeBytes: number
}

export type DownloadError = 'unavailable' | 'unsupported' | 'too_large' | 'too_long' | 'failed'

interface DownloadOptions {
  audioOnly?: boolean
  maxBytes?: number
  maxSeconds?: number
}

/** Downloads one media item to a temp file. The caller deletes `file` when done. */
export async function downloadMedia(url: string, opts: DownloadOptions = {}): Promise<Downloaded | { error: DownloadError; limit?: number }> {
  if (!isMediaUrl(url)) return { error: 'unsupported' }
  if (!(await downloaderAvailable())) return { error: 'unavailable' }

  const maxBytes = opts.maxBytes ?? config.media.maxSendBytes
  const maxSeconds = opts.maxSeconds ?? config.media.maxVideoSeconds
  const common = ['--no-playlist', '--no-warnings', '--no-progress']

  // 1) Metadata only: lets us say "too long" instead of a generic failure, without downloading.
  let info: Record<string, any> = {}
  try {
    const { stdout } = await run(YTDLP, [...common, '-J', url], 60_000)
    info = JSON.parse(stdout.trim() || '{}')
  } catch (err) {
    log.warn({ url, err: String((err as { stderr?: string }).stderr ?? (err as Error).message).slice(0, 300) }, 'yt-dlp metadata failed')
    return { error: 'failed' }
  }
  if (typeof info.duration === 'number' && info.duration > maxSeconds) return { error: 'too_long', limit: maxSeconds }

  // 2) Download.
  const dir = await tempFile('-dl')
  await fs.mkdir(dir, { recursive: true })
  const args = [
    ...common, '--restrict-filenames',
    '--max-filesize', String(maxBytes),
    // "<=?" lets entries without a known duration through.
    '--match-filter', `duration <=? ${maxSeconds}`,
    '--ffmpeg-location', path.dirname(FFMPEG),
    '-o', path.join(dir, '%(id)s.%(ext)s'),
  ]
  if (opts.audioOnly) args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3')
  else args.push('-f', 'b[ext=mp4][height<=720]/bv*[height<=720]+ba/b[height<=720]/b', '--merge-output-format', 'mp4')
  args.push(url)

  try {
    await run(YTDLP, args, 300_000)
  } catch (err) {
    log.warn({ url, err: String((err as { stderr?: string }).stderr ?? (err as Error).message).slice(0, 300) }, 'yt-dlp download failed')
    await cleanup(dir)
    return { error: 'failed' }
  }

  // yt-dlp skips (without failing) files over --max-filesize, and checks it per stream for merged formats.
  const files = (await fs.readdir(dir)).filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
  if (!files.length) {
    await cleanup(dir)
    return { error: 'too_large', limit: maxBytes }
  }

  const src = path.join(dir, files[0]!)
  const ext = path.extname(src).toLowerCase()
  const kind: Downloaded['kind'] =
    opts.audioOnly || (['.mp3', '.m4a', '.opus', '.ogg', '.webm'].includes(ext) && info.vcodec === 'none')
      ? 'audio'
      : ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? 'image' : 'video'

  // Move out of the per-download folder; remux videos with faststart so WhatsApp can stream them.
  const out = await tempFile(kind === 'video' ? '.mp4' : ext)
  if (kind === 'video') await ffmpeg(['-i', src, '-c', 'copy', '-movflags', '+faststart', out]).catch(() => fs.rename(src, out))
  else await fs.rename(src, out)
  await cleanup(dir)

  const size = (await fs.stat(out)).size
  if (size > maxBytes) {
    await cleanup(out)
    return { error: 'too_large', limit: maxBytes }
  }
  const mimetype = kind === 'video' ? 'video/mp4' : kind === 'audio' ? (ext === '.mp3' ? 'audio/mpeg' : 'audio/mp4') : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  return {
    file: out,
    kind,
    mimetype,
    title: info.title,
    uploader: info.uploader ?? info.channel,
    duration: info.duration,
    sizeBytes: size,
  }
}

export function describeDownloadError(error: DownloadError, limit?: number): string {
  switch (error) {
    case 'unavailable': return 'fitur download lagi ga aktif di server (yt-dlp belum dipasang)'
    case 'unsupported': return 'link itu ga bisa kudownload, cuma tiktok/ig/yt/x/fb dkk'
    case 'too_large': return `filenya kegedean${limit ? `, maksimal ${Math.round(limit / 1024 / 1024)} MB` : ''}`
    case 'too_long': {
      const sec = limit ?? config.media.maxVideoSeconds
      return `videonya kepanjangan, maksimal ${sec < 120 ? `${sec} detik` : `${Math.round(sec / 60)} menit`}`
    }
    default: return 'gagal download, linknya private atau kehapus kali'
  }
}
