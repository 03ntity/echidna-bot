// Minimal typings for the parts of node-webpmux the sticker module uses.
declare module 'node-webpmux' {
  class Image {
    exif: Buffer | undefined
    load(source: string | Buffer): Promise<void>
    save(path: null, options?: Record<string, unknown>): Promise<Buffer>
    save(path: string, options?: Record<string, unknown>): Promise<void>
  }
  const webp: { Image: typeof Image }
  export default webp
}
