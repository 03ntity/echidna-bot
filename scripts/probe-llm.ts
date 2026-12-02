/**
 * Probes an OpenAI-compatible endpoint for every capability echidna uses and
 * prints which settings to use. Reads LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
 * from the environment (or .env). Usage: npx tsx scripts/probe-llm.ts
 */
import 'dotenv/config'
import OpenAI from 'openai'
import sharp from 'sharp'

const baseURL = process.env.LLM_BASE_URL!
const model = process.env.LLM_MODEL!
const client = new OpenAI({ baseURL, apiKey: process.env.LLM_API_KEY, timeout: 90_000, maxRetries: 0 })

type Result = { name: string; ok: boolean; detail: string; ms: number }
const results: Result[] = []

async function probe(name: string, fn: () => Promise<string>): Promise<void> {
  const t = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail, ms: Date.now() - t })
  } catch (err) {
    const e = err as { status?: number; message?: string }
    results.push({ name, ok: false, detail: `${e.status ?? ''} ${e.message ?? String(err)}`.trim().slice(0, 200), ms: Date.now() - t })
  }
  const r = results.at(-1)!
  console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name.padEnd(28)} ${String(r.ms).padStart(6)}ms  ${r.detail.replace(/\s+/g, ' ').slice(0, 140)}`)
}

const text = (r: OpenAI.Chat.Completions.ChatCompletion) => (r.choices[0]?.message.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()

console.log(`endpoint ${baseURL}\nmodel    ${model}\n`)

await probe('list models', async () => {
  const list = await client.models.list()
  const ids = list.data.map((m) => m.id)
  return `${ids.length} models; configured model ${ids.includes(model) ? 'listed' : 'NOT listed'}`
})

await probe('chat (max_tokens)', async () => {
  const r = await client.chat.completions.create({ model, max_tokens: 200, messages: [{ role: 'user', content: 'Balas pakai bahasa gaul singkat: halo, lagi ngapain?' }] })
  return `"${text(r)}" finish=${r.choices[0]?.finish_reason}`
})

await probe('chat (max_completion_tokens)', async () => {
  const r = await client.chat.completions.create({ model, max_completion_tokens: 50, messages: [{ role: 'user', content: 'say ok' }] })
  return `"${text(r)}"`
})

await probe('multiple system messages', async () => {
  const r = await client.chat.completions.create({
    model, max_tokens: 50,
    messages: [{ role: 'system', content: 'You are terse.' }, { role: 'system', content: 'Always answer in Indonesian.' }, { role: 'user', content: 'what color is the sky?' }],
  })
  return `"${text(r)}"`
})

await probe('json_schema output', async () => {
  const r = await client.chat.completions.create({
    model, max_tokens: 200,
    messages: [{ role: 'user', content: 'Extract: "Budi suka kopi, umur 20". Reply JSON.' }],
    response_format: { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object', properties: { name: { type: 'string' }, age: { type: 'number' } }, required: ['name', 'age'] } } },
  })
  JSON.parse(text(r).replace(/^```(?:json)?|```$/g, ''))
  return text(r)
})

await probe('json_object output', async () => {
  const r = await client.chat.completions.create({
    model, max_tokens: 200,
    messages: [{ role: 'system', content: 'Reply with a JSON object {"name": string, "age": number}.' }, { role: 'user', content: 'Budi suka kopi, umur 20' }],
    response_format: { type: 'json_object' },
  })
  JSON.parse(text(r).replace(/^```(?:json)?|```$/g, ''))
  return text(r)
})

await probe('tool calling', async () => {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: 'Use tools when needed.' },
    { role: 'user', content: 'ingetin aku besok jam 7 pagi minum obat' },
  ]
  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [{
    type: 'function',
    function: { name: 'create_reminder', description: 'Schedule a reminder.', parameters: { type: 'object', properties: { schedule: { type: 'string' }, message: { type: 'string' } }, required: ['schedule', 'message'] } },
  }]
  const r1 = await client.chat.completions.create({ model, max_tokens: 400, messages, tools, tool_choice: 'auto' })
  const call = r1.choices[0]?.message.tool_calls?.[0]
  if (!call || call.type !== 'function') throw new Error(`no tool call; said "${text(r1)}"`)
  messages.push({ role: 'assistant', content: r1.choices[0]!.message.content ?? '', tool_calls: [call] })
  messages.push({ role: 'tool', tool_call_id: call.id, content: 'Reminder #1 set.' })
  const r2 = await client.chat.completions.create({ model, max_tokens: 200, messages, tools })
  return `called ${call.function.name}(${call.function.arguments}) → "${text(r2)}"`
})

await probe('vision (image_url)', async () => {
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer()
  const r = await client.chat.completions.create({
    model, max_tokens: 50,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'What single color fills this image? One word.' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] }],
  })
  const answer = text(r)
  if (!/red|merah/i.test(answer)) throw new Error(`answered "${answer}" (expected red: image probably not seen)`)
  return `"${answer}"`
})

await probe('embeddings', async () => {
  const embedModel = process.env.EMBED_MODEL || 'text-embedding-3-small'
  const r = await client.embeddings.create({ model: embedModel, input: ['halo'] })
  return `${embedModel}: ${r.data[0]?.embedding.length} dims`
})

const ok = (n: string) => results.find((r) => r.name === n)?.ok
console.log('\nSuggested .env:')
console.log(`LLM_MAX_TOKENS_PARAM=${ok('chat (max_tokens)') ? 'max_tokens' : ok('chat (max_completion_tokens)') ? 'max_completion_tokens' : '?'}`)
console.log(`LLM_JSON_MODE=${ok('json_schema output') ? 'json_schema' : ok('json_object output') ? 'json_object' : 'prompt'}`)
console.log(`LLM_TOOLS=${ok('tool calling') ? 'true' : 'false'}`)
console.log(`LLM_VISION=${ok('vision (image_url)') ? 'true' : 'false   # or set LLM_VISION_MODEL to a model that sees images'}`)
console.log(`EMBED_MODEL=${ok('embeddings') ? process.env.EMBED_MODEL || 'text-embedding-3-small' : '   # endpoint has no embeddings; keyword search is used'}`)
