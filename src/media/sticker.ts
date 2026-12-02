import fs from 'node:fs/promises'
import sharp from 'sharp'
import webp from 'node-webpmux'
import { config } from '../config'
import { cleanup, ffmpeg, tempFile } from './bin'

/**
 * WhatsApp stickers: 512x512 WebP (animated for video/gif, max ~6s) with the
 * pack name / author stored in the WebP EXIF chunk the way WhatsApp reads it.
 */

const MAX_STICKER_BYTES = 1_000_000

export interface StickerMeta {
  pack?: string
  author?: string
}

function exifFor(meta: StickerMeta): Buffer {
  const json = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': `echidna-${Date.now()}`,
      'sticker-pack-name': meta.pack || config.media.stickerPack || config.bot.name,
      'sticker-pack-publisher': meta.author || config.media.stickerAuthor || '',
      emojis: [''],
    }),
    'utf8',
  )
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
  const exif = Buffer.concat([header, json])
  exif.writeUIntLE(json.length, 14, 4)
  return exif
}

/** Writes pack/author metadata into an existing WebP sticker. */
export async function withStickerMeta(webpBytes: Uint8Array, meta: StickerMeta): Promise<Buffer> {
  const img = new webp.Image()
  await img.load(Buffer.from(webpBytes))
  img.exif = exifFor(meta)
  return (await img.save(null)) as Buffer
}

function escapeXml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!)
}

/** Classic meme caption: white text, black outline, top and/or bottom. */
function captionSvg(top?: string, bottom?: string): Buffer {
  const line = (text: string, y: number) => {
    const t = escapeXml(text.toUpperCase())
    const size = Math.max(28, Math.min(64, Math.floor(900 / Math.max(8, t.length))))
    return `<text x="256" y="${y}" font-size="${size}" text-anchor="middle" dominant-baseline="${y < 256 ? 'hanging' : 'auto'}"
      font-family="Impact, 'Arial Black', Arial, sans-serif" font-weight="900" fill="white" stroke="black" stroke-width="${Math.max(3, size / 12)}" paint-order="stroke">${t}</text>`
  }
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">${top ? line(top, 14) : ''}${bottom ? line(bottom, 498) : ''}</svg>`)
}

/** Static sticker from image bytes (jpg/png/webp/gif first frame). */
export async function imageToSticker(bytes: Uint8Array, meta: StickerMeta & { top?: string; bottom?: string } = {}): Promise<Buffer> {
  let img = sharp(Buffer.from(bytes), { animated: false }).resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
  if (meta.top || meta.bottom) {
    const base = await img.png().toBuffer()
    img = sharp(base).composite([{ input: captionSvg(meta.top, meta.bottom) }])
  }
  let quality = 80
  let out = await img.webp({ quality }).toBuffer()
  while (out.length > MAX_STICKER_BYTES && quality > 30) {
    quality -= 15
    out = await sharp(out).webp({ quality }).toBuffer()
  }
  return withStickerMeta(out, meta)
}

/** Animated sticker from a video/gif file: first 6 seconds, 512x512, transparent padding. */
export async function videoToSticker(file: string, meta: StickerMeta = {}): Promise<Buffer> {
  const out = await tempFile('.webp')
  try {
    for (const [fps, q] of [[15, 60], [12, 45], [10, 30]] as const) {
      await ffmpeg([
        '-i', file, '-t', '6', '-an',
        '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        '-c:v', 'libwebp', '-loop', '0', '-lossless', '0', '-q:v', String(q), '-preset', 'default', '-vsync', '0', out,
      ])
      const bytes = await fs.readFile(out)
      if (bytes.length <= MAX_STICKER_BYTES) return withStickerMeta(bytes, meta)
    }
    return withStickerMeta(await fs.readFile(out), meta)
  } finally {
    await cleanup(out)
  }
}

/** Sticker back to something viewable: PNG for static, MP4 for animated. */
export async function stickerToMedia(bytes: Uint8Array): Promise<{ kind: 'image'; data: Buffer } | { kind: 'video'; file: string }> {
  const meta = await sharp(Buffer.from(bytes), { animated: true }).metadata()
  if ((meta.pages ?? 1) <= 1) return { kind: 'image', data: await sharp(Buffer.from(bytes)).png().toBuffer() }
  const gif = await tempFile('.gif')
  const mp4 = await tempFile('.mp4')
  try {
    await sharp(Buffer.from(bytes), { animated: true }).gif().toFile(gif)
    await ffmpeg(['-i', gif, '-movflags', '+faststart', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', mp4])
    return { kind: 'video', file: mp4 }
  } finally {
    await cleanup(gif)
  }
}
