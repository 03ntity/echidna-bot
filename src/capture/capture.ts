import { z } from 'zod'
import type { WaClient, WaIncomingMessageEvent } from 'zapo-js'
import { describeError, extract, textPart, type Part } from '../ai/llm'
import { mediaEvidence } from '../analyze/media'
import { fetchUrlEvidence } from '../analyze/url'
import { extractUrls, normalizeUrl } from '../analyze/urls'
import { bumpSeen, findItemByUrl, getRule, recentMessages, recordShare, upsertItem, type Item, type ItemKind } from '../db'
import { localIso } from '../features/time'
import { log } from '../logger'
import { indexItems } from '../memory/archive'
import { mediaInfo, senderOf, type MediaInfo } from '../wa/message'

/**
 * Decides whether a group message holds something worth archiving and, if so,
 * stores it as an item with its context. Cheap heuristics run first so most
 * chatter never reaches the LLM.
 */

const KEYWORDS =
  /\b(deadline|dl|tenggat|batas|pengumuman|info|penting|wajib|jangan lupa|rapat|meeting|zoom|meet|jadwal|besok|lusa|tanggal|tgl|jam \d|pukul|kumpul|iuran|transfer|bayar|tugas|pr|ujian|uas|uts|kuis|quiz|daftar|pendaftaran|form|link|disepakati|sepakat|fix|keputusan|diputuskan|pindah|batal|diundur|dimajukan)\b/i

export function looksImportant(text: string | undefined, media: MediaInfo | undefined): boolean {
  if (media && media.kind !== 'sticker' && media.kind !== 'audio') return true
  if (!text) return false
  if (extractUrls(text).length) return true
  return text.length >= 40 && KEYWORDS.test(text)
}

const KINDS = ['link', 'file', 'announcement', 'decision', 'event', 'task', 'media'] as const

const CaptureSchema = z.object({
  important: z.boolean().describe('True only if group members would plausibly want to find this again later.'),
  items: z
    .array(
      z.object({
        kind: z.enum(KINDS),
        url: z.string().nullable().describe('The exact URL from the message this item is about, or null.'),
        title: z.string().describe('Short Indonesian title, max ~8 words.'),
        summary: z.string().describe('1-2 Indonesian sentences: what it is and why it matters, including who needs to do what.'),
        category: z.string().describe('One lowercase word, e.g. form, dokumen, materi, meeting, repo, desain, video, tugas, acara, keuangan, info, lainnya.'),
        tags: z.array(z.string()).describe('2-5 lowercase search keywords.'),
        deadline: z.string().nullable().describe(`ISO 8601 date-time with the local UTC offset (${localIso(Date.now()).slice(-6)}) if the item has a deadline or event time, else null.`),
      }),
    )
    .describe('Empty when important is false.'),
})

function captureSystem(): string {
  return `You archive important information shared in an Indonesian WhatsApp group.
Given a new message, the recent conversation and any fetched link / media content, decide what (if anything) is worth storing.

Store: links to forms, documents, materials, meetings, repos, designs, registrations; shared files; announcements; decisions the group agreed on; events and deadlines; tasks assigned to people.
Skip: memes, stickers, jokes, casual chatter, reactions, social-media entertainment links, and anything the group's own rule says to ignore.

Use the surrounding messages to explain a bare link ("ini linknya" after someone asked for the form). Resolve relative dates ("besok jam 7") against the message time. Write titles and summaries in Indonesian.`
}

interface CaptureResult {
  stored: Item[]
  duplicates: Item[]
}

export async function captureMessage(
  client: WaClient,
  event: WaIncomingMessageEvent,
  text: string | undefined,
  message: NonNullable<WaIncomingMessageEvent['message']>,
): Promise<CaptureResult> {
  const chat = event.key.remoteJid
  const sender = senderOf(event)
  const ts = event.timestampSeconds ?? Math.floor(Date.now() / 1000)
  const urls = extractUrls(text)
  const media = mediaInfo(message)

  // Same link shared again: bump it instead of re-analyzing.
  const known = urls.map((u) => ({ url: u, item: findItemByUrl(chat, normalizeUrl(u)) }))
  const fresh = known.filter((k) => !k.item).map((k) => k.url)
  const repeats = known.flatMap((k) => (k.item ? [k.item] : []))
  for (const item of repeats) bumpSeen(item.id)
  const textWithoutUrls = (text ?? '').replace(/https?:\/\/\S+|www\.\S+/gi, '').trim()
  if (!fresh.length && !media && repeats.length && textWithoutUrls.length < 25) {
    return { stored: [], duplicates: repeats }
  }

  const evidence: Part[] = []
  for (const url of fresh.slice(0, 3)) evidence.push(...(await fetchUrlEvidence(url)).blocks)
  if (media) {
    const m = await mediaEvidence(client, event, message)
    if (m) evidence.push(...m.blocks)
  }

  const rule = getRule(chat)
  const history = recentMessages(chat, 8)
    .filter((m) => m.id !== event.key.id)
    .map((m) => `[${localIso(m.ts * 1000)}] ${m.sender_name ?? 'someone'}: ${m.text ?? `<${m.kind}>`}`)
    .join('\n')

  const content: Part[] = [
    textPart(
      [
        rule ? `<group_rule>\nKeep: ${rule.keep}\nIgnore: ${rule.ignore || '-'}\n</group_rule>` : '<group_rule>default: keep anything useful later</group_rule>',
        `<recent_messages>\n${history || '(none)'}\n</recent_messages>`,
        `<new_message time="${localIso(ts * 1000)}" from="${event.pushName ?? 'someone'}">\n${text ?? `(no text, ${media?.kind ?? 'unknown'} only)`}\n</new_message>`,
        evidence.length ? 'Fetched content for the links / media in the new message follows.' : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    ),
    ...evidence,
  ]

  let result: z.infer<typeof CaptureSchema>
  try {
    result = await extract(CaptureSchema, { fast: true, effort: 'low', system: captureSystem(), content, maxTokens: 3000 })
  } catch (err) {
    describeError(err)
    return { stored: [], duplicates: repeats }
  }
  if (!result.important) return { stored: [], duplicates: repeats }

  const stored: Item[] = []
  for (const raw of result.items.slice(0, 5)) {
    const url = raw.url && urls.find((u) => u === raw.url || normalizeUrl(u) === normalizeUrl(raw.url!)) ? raw.url : null
    const kind: ItemKind = media && !url && raw.kind === 'link' ? 'file' : raw.kind
    const deadlineMs = raw.deadline ? Date.parse(raw.deadline) : NaN
    const { item, duplicate } = upsertItem({
      chat,
      msg_id: event.key.id,
      sender,
      sender_name: event.pushName ?? null,
      ts,
      kind,
      category: raw.category || null,
      title: raw.title,
      summary: raw.summary,
      url,
      url_norm: url ? normalizeUrl(url) : null,
      tags: JSON.stringify(raw.tags ?? []),
      deadline_ts: Number.isFinite(deadlineMs) ? Math.floor(deadlineMs / 1000) : null,
    })
    if (duplicate) repeats.push(item)
    else {
      stored.push(item)
      recordShare(chat, sender, item.category)
    }
  }
  log.info({ chat, stored: stored.map((i) => i.title) }, 'Captured items')
  void indexItems(stored).catch(() => undefined)
  return { stored, duplicates: repeats }
}
