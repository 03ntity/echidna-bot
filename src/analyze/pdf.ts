import { extractText } from 'unpdf'
import { textPart, type Part } from '../ai/llm'
import { log } from '../logger'

const MAX_CHARS = 30_000

/**
 * PDFs are turned into text locally, because most OpenAI-compatible endpoints
 * do not accept PDF input. Scanned (image-only) PDFs come out empty.
 */
export async function pdfParts(bytes: Uint8Array, label: string): Promise<Part[]> {
  try {
    const { totalPages, text } = await extractText(new Uint8Array(bytes), { mergePages: true })
    const clean = text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim()
    if (!clean) return [textPart(`${label}: ${totalPages}-page PDF with no extractable text (probably scanned).`)]
    const cut = clean.length > MAX_CHARS
    return [textPart(`${label} (${totalPages} pages${cut ? ', truncated' : ''}):\n${clean.slice(0, MAX_CHARS)}`)]
  } catch (err) {
    log.warn({ err }, 'PDF text extraction failed')
    return [textPart(`${label}: the PDF could not be read.`)]
  }
}
