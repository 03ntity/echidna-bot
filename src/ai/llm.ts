import OpenAI from 'openai'
import { z } from 'zod'
import { config } from '../config'
import { log } from '../logger'

/**
 * Provider-neutral LLM client. Talks to any OpenAI-compatible Chat Completions
 * endpoint (OpenAI, OpenRouter, Groq, Together, DeepSeek, Gemini's OpenAI
 * endpoint, Ollama, LM Studio, vLLM, ...). Everything provider-specific is a
 * config switch so the rest of the code never changes.
 */

export const llm = new OpenAI({
  baseURL: config.llm.baseURL,
  apiKey: config.llm.apiKey || 'not-needed',
  timeout: 120_000,
  maxRetries: 2,
})

// ---------- neutral content parts ----------

/** Content the analyzers produce; converted to the wire format here. */
export type Part = { type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string }

export function textPart(text: string): Part {
  return { type: 'text', text }
}

export function imagePart(bytes: Uint8Array, mediaType: string): Part {
  const supported = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']
  return { type: 'image', mediaType: supported.includes(mediaType) ? mediaType : 'image/jpeg', data: Buffer.from(bytes).toString('base64') }
}

export function hasImages(parts: Part[]): boolean {
  return parts.some((p) => p.type === 'image')
}

type ContentPart = OpenAI.Chat.Completions.ChatCompletionContentPart

function toWire(parts: Part[]): ContentPart[] {
  return parts.map((p): ContentPart => {
    if (p.type === 'text') return { type: 'text', text: p.text }
    if (!config.llm.vision) return { type: 'text', text: '[an image was here, but the configured model cannot see images]' }
    return { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } }
  })
}

// ---------- calls ----------

type Effort = 'low' | 'medium' | 'high'

interface CallOptions {
  /** Use LLM_FAST_MODEL (cheap per-message classification). */
  fast?: boolean
  effort?: Effort
  maxTokens?: number
  system: string
  content: string | Part[]
}

function pickModel(opts: CallOptions, parts: Part[]): string {
  if (hasImages(parts) && config.llm.vision) return config.llm.visionModel
  return opts.fast ? config.llm.fastModel : config.llm.model
}

function buildParams(opts: CallOptions): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
  const parts = typeof opts.content === 'string' ? [textPart(opts.content)] : opts.content
  const onlyText = parts.every((p) => p.type === 'text')
  const maxTokens = opts.maxTokens ?? 4000
  return {
    model: pickModel(opts, parts),
    messages: [
      { role: 'system', content: opts.system },
      // Plain string content is the most widely supported shape.
      { role: 'user', content: onlyText ? parts.map((p) => (p as { text: string }).text).join('\n\n') : toWire(parts) },
    ],
    ...(config.llm.maxTokensParam === 'max_completion_tokens' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
    ...(config.llm.sendReasoningEffort && opts.effort ? { reasoning_effort: opts.effort } : {}),
    ...(config.llm.temperature != null ? { temperature: config.llm.temperature } : {}),
  }
}

function firstText(res: OpenAI.Chat.Completions.ChatCompletion): string {
  const choice = res.choices[0]
  if (!choice) throw new Error('LLM returned no choices')
  if (choice.finish_reason === 'length') log.warn({ model: res.model }, 'LLM hit the token limit; output may be cut short')
  if (choice.finish_reason === 'content_filter') throw new Error('LLM response was blocked by the provider content filter')
  const msg = choice.message as { content?: string | null; refusal?: string | null }
  if (msg.refusal) throw new Error(`LLM refused: ${msg.refusal}`)
  // Some reasoning models wrap thoughts in <think> tags inside the content.
  // An unclosed <think> (cut off by the token limit) is dropped to the end: never send raw reasoning.
  return (msg.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim()
}

/** Plain-text completion. */
export async function complete(opts: CallOptions): Promise<string> {
  const res = await llm.chat.completions.create(buildParams(opts))
  return firstText(res)
}

// ---------- structured output ----------

type JsonMode = 'json_schema' | 'json_object' | 'prompt'
/** In "auto" mode the first mode each model accepts is remembered for the rest of the run. */
const detectedMode = new Map<string, JsonMode>()

function jsonCandidates(model: string): JsonMode[] {
  if (config.llm.jsonMode !== 'auto') return [config.llm.jsonMode]
  const known = detectedMode.get(model)
  return known ? [known] : ['json_schema', 'json_object', 'prompt']
}

function parseJson(text: string): unknown {
  const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1))
    throw new Error('LLM output is not JSON')
  }
}

/** Structured completion validated with zod. Works on endpoints with or without native JSON schema support. */
export async function extract<S extends z.ZodType>(schema: S, opts: CallOptions): Promise<z.infer<S>> {
  const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, unknown>
  const schemaText = JSON.stringify(jsonSchema)
  let lastError: unknown

  const model = buildParams(opts).model
  for (const mode of jsonCandidates(model)) {
    const params = buildParams({
      ...opts,
      system: `${opts.system}\n\nRespond with a single JSON object only, no prose, matching this JSON schema:\n${schemaText}`,
    })
    if (mode === 'json_schema') {
      params.response_format = { type: 'json_schema', json_schema: { name: 'result', schema: jsonSchema, strict: false } }
    } else if (mode === 'json_object') {
      params.response_format = { type: 'json_object' }
    }

    try {
      const res = await llm.chat.completions.create(params)
      const parsed = schema.safeParse(parseJson(firstText(res)))
      if (config.llm.jsonMode === 'auto') detectedMode.set(model, mode)
      if (parsed.success) return parsed.data
      lastError = parsed.error
      log.debug({ mode, issues: parsed.error.issues.slice(0, 3) }, 'LLM JSON did not match the schema')
      // A valid call with a bad shape: one more try in the same mode is pointless here; fall through.
      break
    } catch (err) {
      lastError = err
      // Only an unsupported response_format should move us to the next mode.
      if (err instanceof OpenAI.BadRequestError && mode !== 'prompt') {
        log.info({ mode }, 'Endpoint rejected this JSON mode; trying the next one')
        continue
      }
      throw err
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Structured output failed')
}

// ---------- conversation with tools ----------

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam

export interface Tool<C> {
  name: string
  description: string
  schema: z.ZodObject<z.ZodRawShape>
  /** Hide the tool for this turn (e.g. group-only tools in a private chat). */
  available?: (ctx: C) => boolean
  run: (args: any, ctx: C) => Promise<string>
}

export function userContent(parts: Part[]): string | ContentPart[] {
  return parts.every((p) => p.type === 'text') ? parts.map((p) => (p as { text: string }).text).join('\n\n') : toWire(parts)
}

/** Models that rejected the `tools` parameter; tools are not offered to them again this run. */
const toolsUnsupported = new Set<string>()

interface ConverseOptions<C> {
  messages: ChatMessage[]
  tools: Tool<C>[]
  ctx: C
  hasImages?: boolean
  maxTokens?: number
  maxRounds?: number
  maxCalls?: number
  onToolCall?: (name: string, args: unknown) => void
}

/**
 * Runs a chat turn, letting the model call tools until it answers in text.
 * Budgets keep a confused model from looping: a few rounds, a few calls, and
 * a final tool-less request if the budget runs out.
 */
export async function converse<C>(opts: ConverseOptions<C>): Promise<{ text: string; toolsUsed: string[] }> {
  const maxRounds = opts.maxRounds ?? 3
  const maxCalls = opts.maxCalls ?? 4
  const tools = opts.tools.filter((t) => !t.available || t.available(opts.ctx))
  const byName = new Map(tools.map((t) => [t.name, t]))
  const messages = [...opts.messages]
  const toolsUsed: string[] = []
  const model = opts.hasImages && config.llm.vision ? config.llm.visionModel : config.llm.model
  const maxTokens = opts.maxTokens ?? 2000

  for (let round = 0; ; round++) {
    const offerTools = config.llm.tools && !toolsUnsupported.has(model) && tools.length > 0 && round < maxRounds && toolsUsed.length < maxCalls
    const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
      model,
      messages,
      ...(config.llm.maxTokensParam === 'max_completion_tokens' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
      ...(config.llm.temperature != null ? { temperature: config.llm.temperature } : {}),
    }
    if (offerTools) {
      params.tools = tools.map((t) => ({
        type: 'function' as const,
        function: { name: t.name, description: t.description, parameters: z.toJSONSchema(t.schema, { target: 'draft-7' }) as Record<string, unknown> },
      }))
      params.tool_choice = 'auto'
    }

    let res: OpenAI.Chat.Completions.ChatCompletion
    try {
      res = await llm.chat.completions.create(params)
    } catch (err) {
      // Only a rejection of the very first request says the model cannot do tools at all.
      if (offerTools && round === 0 && err instanceof OpenAI.BadRequestError && /tool/i.test(err.message)) {
        log.warn('Endpoint rejected tool calling; continuing without tools')
        toolsUnsupported.add(model)
        continue
      }
      throw err
    }

    const choice = res.choices[0]
    const calls = choice?.message.tool_calls?.filter((c) => c.type === 'function') ?? []
    if (!offerTools || !calls.length) return { text: firstText(res), toolsUsed }

    messages.push({ role: 'assistant', content: choice!.message.content ?? '', tool_calls: calls })
    for (const call of calls) {
      const fn = (call as { function: { name: string; arguments: string } }).function
      let result: string
      const tool = byName.get(fn.name)
      if (!tool) result = `Unknown tool "${fn.name}".`
      else if (toolsUsed.length >= maxCalls) result = 'Tool budget used up; answer with what you have.'
      else {
        let raw: unknown = {}
        try {
          raw = fn.arguments ? JSON.parse(fn.arguments) : {}
        } catch {
          raw = undefined
        }
        const parsed = tool.schema.safeParse(raw)
        if (!parsed.success) result = `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
        else {
          opts.onToolCall?.(tool.name, parsed.data)
          toolsUsed.push(tool.name)
          try {
            result = await tool.run(parsed.data, opts.ctx)
          } catch (err) {
            log.error({ err, tool: tool.name }, 'Tool failed')
            result = `Tool "${tool.name}" failed.`
          }
        }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.slice(0, 3000) })
    }
  }
}

/** Logs LLM failures with the right severity and returns a short reason. */
export function describeError(err: unknown): string {
  if (err instanceof OpenAI.RateLimitError) {
    log.warn('LLM rate limited')
    return 'rate_limited'
  }
  if (err instanceof OpenAI.AuthenticationError) {
    log.error('LLM authentication failed; check LLM_API_KEY')
    return 'auth'
  }
  if (err instanceof OpenAI.BadRequestError) {
    log.error({ err: err.message }, 'LLM rejected the request')
    return 'bad_request'
  }
  if (err instanceof OpenAI.APIConnectionError) {
    log.error({ err: err.message, baseURL: config.llm.baseURL }, 'Cannot reach the LLM endpoint')
    return 'connection'
  }
  if (err instanceof OpenAI.APIError) {
    log.error({ status: err.status, err: err.message }, 'LLM API error')
    return 'api_error'
  }
  log.error({ err }, 'Unexpected LLM error')
  return 'unknown'
}
