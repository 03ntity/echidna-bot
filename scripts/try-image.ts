/**
 * Live check: someone replies to a friend's captioned photo and asks the bot
 * about it. Builds the same evidence the responder builds (sender + caption
 * header, then the image) and asks the LLM in .env.
 * Usage: npx tsx scripts/try-image.ts
 */
import sharp from 'sharp'

process.env.LOG_LEVEL = 'warn'
const { converse, imagePart, textPart, userContent } = await import('../src/ai/llm')
const persona = await import('../src/ai/persona')
const { splitBubbles } = await import('../src/wa/sender')

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="420">
  <rect width="640" height="420" fill="#f6e7c8"/>
  <circle cx="200" cy="230" r="120" fill="#c0392b"/><circle cx="200" cy="230" r="100" fill="#e8d3a8"/>
  <circle cx="170" cy="210" r="28" fill="#8e5a3c"/><circle cx="230" cy="215" r="28" fill="#8e5a3c"/><circle cx="200" cy="260" r="28" fill="#8e5a3c"/>
  <text x="360" y="150" font-size="40" font-family="Arial" font-weight="bold" fill="#333">BAKSO</text>
  <text x="360" y="200" font-size="30" font-family="Arial" fill="#333">Pak Kumis</text>
  <text x="360" y="260" font-size="34" font-family="Arial" fill="#c0392b">Rp15.000</text>
</svg>`
const png = await sharp(Buffer.from(svg)).png().toBuffer()

async function ask(label: string, senderName: string, mode: 'friend' | 'romantic', question: string, header: string) {
  const messages = [
    { role: 'system' as const, content: persona.personaSystem() },
    { role: 'system' as const, content: persona.turnContext({ mode, isGroup: true, groupName: 'Kelas TI-3A', botIsAdmin: false, senderName, senderIsAdmin: false }) },
    {
      role: 'system' as const,
      content: `${persona.styleExamplesFor(question, mode)}\n\nThe latest message, from ${senderName}, is directed at YOU (they mentioned you as @echi or replied to you). Answer it as yourself.`,
    },
    { role: 'user' as const, content: userContent([textPart(`[${senderName}]: ${question}`), textPart(header), imagePart(png, 'image/png')]) },
  ]
  const t = Date.now()
  const { text } = await converse({ messages, tools: [], ctx: {}, hasImages: true, maxTokens: 800 })
  console.log(`\n${label}\n${senderName}: ${question}`)
  for (const b of splitBubbles(persona.sanitizeReply(text.replace(/\[NO_REPLY\]/gi, '').trim()))) console.log(`  echi: ${b}`)
  console.log(`        (${Date.now() - t}ms)`)
}

await ask(
  '--- reply ke foto Andi (ada caption) ---',
  'Rina', 'romantic',
  '@echi gambar apa ini yang dikirim oleh temanku?',
  'The message being replied to: Andi sent this image with the caption: "makan siang hari ini, murah meriah 😋":',
)
await ask(
  '--- tanya tanpa reply (bot ambil media terakhir di chat) ---',
  'Budi', 'friend',
  '@echi itu foto apa barusan',
  'The most recent media in this chat (they did not reply to it, so it is probably what they mean): Andi sent this image with the caption: "makan siang hari ini, murah meriah 😋":',
)
await ask(
  '--- tanya detail ---',
  'Budi', 'friend',
  '@echi itu harganya brp? worth ga?',
  'The message being replied to: Andi sent this image with the caption: "makan siang hari ini, murah meriah 😋":',
)
