import 'dotenv/config'
import path from 'node:path'

// AI_BASE_URL / AI_API_KEY / AI_MODEL are accepted as aliases of the LLM_* names.
for (const key of ['BASE_URL', 'API_KEY', 'MODEL'] as const) {
  if (!process.env[`LLM_${key}`] && process.env[`AI_${key}`]) process.env[`LLM_${key}`] = process.env[`AI_${key}`]
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}


/** Positive number from the environment; anything else (empty, "5/min", "abc") falls back to the default. */
function num(name: string, fallback: number, min = 1): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < min) {
    console.warn(`[config] ${name}=${raw} is not a valid number; using ${fallback}`)
    return fallback
  }
  return n
}

/** Timezone from TZ, validated once so a typo cannot crash schedulers later. */
function timezone(): string {
  const tz = process.env.TZ || 'Asia/Jakarta'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    console.warn(`[config] TZ=${tz} is not a valid timezone; using Asia/Jakarta`)
    return 'Asia/Jakarta'
  }
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(value)
}

function jsonMode(value: string | undefined): 'auto' | 'json_schema' | 'json_object' | 'prompt' {
  return value === 'json_schema' || value === 'json_object' || value === 'prompt' ? value : 'auto'
}

const dataDir = path.resolve(process.env.DATA_DIR || './data')
const model = process.env.LLM_MODEL || 'gpt-4o-mini'

export const config = {
  llm: {
    /** Any OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1 or http://localhost:11434/v1 */
    baseURL: process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
    model,
    fastModel: process.env.LLM_FAST_MODEL || model,
    visionModel: process.env.LLM_VISION_MODEL || model,
    /** Whether images (and video frames) are sent to the model at all. */
    vision: bool(process.env.LLM_VISION, true),
    /** How structured output is requested; "auto" tries json_schema → json_object → prompt-only. */
    jsonMode: jsonMode(process.env.LLM_JSON_MODE),
    /** Newer OpenAI models want max_completion_tokens; most compatible servers take max_tokens. */
    maxTokensParam: process.env.LLM_MAX_TOKENS_PARAM === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
    /** Send reasoning_effort (only for reasoning models that accept it). */
    sendReasoningEffort: bool(process.env.LLM_REASONING_EFFORT, false),
    temperature: process.env.LLM_TEMPERATURE ? num('LLM_TEMPERATURE', 0.7, 0) : undefined,
    /** Function calling; turn off for endpoints/models without tool support. */
    tools: bool(process.env.LLM_TOOLS, true),
  },
  stt: {
    /** Speech-to-text model on an OpenAI-compatible /audio/transcriptions endpoint. Empty = voice notes are not transcribed. */
    model: process.env.STT_MODEL || '',
    baseURL: process.env.STT_BASE_URL || process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.STT_API_KEY || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
    language: process.env.STT_LANGUAGE || 'id',
  },
  embed: {
    /** OpenAI-compatible /embeddings model. Empty = memory and archive use keyword search only. */
    model: process.env.EMBED_MODEL || '',
    baseURL: process.env.EMBED_BASE_URL || process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.EMBED_API_KEY || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
  },
  memory: {
    enabled: bool(process.env.MEMORY_ENABLED, true),
    /** Extract after this many new messages from one person in one chat... */
    batchSize: num('MEMORY_BATCH', 8),
    /** ...or once they have been quiet this long (seconds) with at least 2 new messages. */
    idleSeconds: num('MEMORY_IDLE_SECONDS', 300),
    /** Facts kept per person; the least important / least used are pruned beyond this. */
    maxPerPerson: num('MEMORY_MAX_PER_PERSON', 200),
  },
  persona: {
    defaultMode: (process.env.PERSONA_DEFAULT_MODE === 'romantic' ? 'romantic' : 'friend') as 'friend' | 'romantic',
    /** Phone numbers (digits) always treated as the partner, unless changed with /persona. */
    partners: new Set(list(process.env.PERSONA_PARTNERS).map((n) => n.replace(/\D/g, ''))),
  },
  media: {
    /** Biggest file the bot downloads from social links and sends back. */
    maxSendBytes: num('MEDIA_MAX_MB', 64) * 1024 * 1024,
    /** Longest video the bot downloads from social links. */
    maxVideoSeconds: num('MEDIA_MAX_SECONDS', 600),
    /** Longest linked video the bot downloads just to watch (analysis). */
    maxAnalyzeSeconds: num('MEDIA_ANALYZE_MAX_SECONDS', 180),
    stickerPack: process.env.STICKER_PACK || '',
    stickerAuthor: process.env.STICKER_AUTHOR || '',
  },
  tts: {
    /** off | auto (voice reply when they sent a voice note) | voice (always) | both (text + voice) */
    replyMode: (['auto', 'voice', 'both'].includes(process.env.TTS_REPLY_MODE ?? '') ? process.env.TTS_REPLY_MODE : 'off') as 'off' | 'auto' | 'voice' | 'both',
    /** openai = any OpenAI-compatible /audio/speech endpoint; edge = the edge-tts CLI (free). */
    provider: (process.env.TTS_PROVIDER === 'edge' ? 'edge' : 'openai') as 'openai' | 'edge',
    model: process.env.TTS_MODEL || '',
    voice: process.env.TTS_VOICE || '',
    baseURL: process.env.TTS_BASE_URL || process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: process.env.TTS_API_KEY || process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
    maxChars: num('TTS_MAX_CHARS', 400),
  },
  search: {
    tavilyKey: process.env.TAVILY_API_KEY || '',
  },
  limits_chat: {
    perUserPerMinute: num('RATE_USER_PER_MIN', 5),
    perChatPerMinute: num('RATE_CHAT_PER_MIN', 15),
  },
  wa: {
    sessionId: process.env.WA_SESSION_ID || 'echidna',
    pairPhone: process.env.WA_PAIR_PHONE?.replace(/\D/g, '') || undefined,
  },
  bot: {
    name: (process.env.BOT_NAME || 'echi').toLowerCase(),
    allowedGroups: new Set(list(process.env.ALLOWED_GROUPS)),
    owners: new Set(list(process.env.BOT_OWNERS).map((n) => n.replace(/\D/g, ''))),
    timezone: timezone(),
    /** Owner-only /eval and /exec run code on this machine; off unless explicitly enabled. */
    ownerEval: bool(process.env.OWNER_EVAL, false),
  },
  paths: {
    dataDir,
    db: path.join(dataDir, 'echidna.sqlite'),
    waStore: path.join(dataDir, 'wa-state.sqlite'),
    tmp: path.join(dataDir, 'tmp'),
    /** Folder with persona.md and examples.jsonl; point PERSONA_DIR at your own persona. */
    persona: path.resolve(process.env.PERSONA_DIR || 'persona'),
  },
  limits: {
    /** Biggest media file the bot will download for analysis. */
    maxMediaBytes: 25 * 1024 * 1024,
    /** Frames sampled from a video for analysis. */
    videoFrames: 6,
    /** Biggest HTML page fetched when analyzing a URL. */
    maxHtmlBytes: 2 * 1024 * 1024,
    /** Recent group messages given to the LLM as conversation context. */
    contextMessages: 30,
  },
} as const

export type Config = typeof config
