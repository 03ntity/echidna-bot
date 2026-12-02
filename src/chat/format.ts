import { config } from '../config'
import type { Item, StoredMessage } from '../db'

const fmtDate = new Intl.DateTimeFormat('id-ID', {
  timeZone: config.bot.timezone,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
})

export function localTime(ts: number): string {
  return fmtDate.format(new Date(ts * 1000))
}

/** One item as the LLM sees it in a prompt. */
export function itemForPrompt(item: Item): string {
  const parts = [
    `#${item.id} [${item.kind}${item.category ? '/' + item.category : ''}] ${item.title}`,
    `  ${item.summary}`,
    item.url && `  url: ${item.url}`,
    `  shared by ${item.sender_name ?? 'someone'} on ${localTime(item.ts)}${item.seen_count > 1 ? ` (shared ${item.seen_count}x)` : ''}`,
    item.deadline_ts && `  deadline/time: ${localTime(item.deadline_ts)}${item.status === 'expired' ? ' (passed)' : ''}`,
    item.status === 'dead' && '  note: link looks dead now',
  ]
  return parts.filter(Boolean).join('\n')
}

export function itemsForPrompt(items: Item[]): string {
  return items.length ? items.map(itemForPrompt).join('\n') : '(no archived items)'
}

export function messagesForPrompt(messages: StoredMessage[]): string {
  return messages
    .map((m) => `[${localTime(m.ts)}] ${m.from_me ? `${config.bot.name} (you)` : m.sender_name ?? 'someone'}: ${m.text ?? `<${m.kind}>`}`)
    .join('\n')
}

/** Deterministic short list for commands that do not need the LLM. */
export function itemsAsList(items: Item[]): string {
  return items
    .map((item, i) => {
      const lines = [`${i + 1}. ${item.title}${item.deadline_ts ? ` — ${localTime(item.deadline_ts)}` : ''}`]
      if (item.url) lines.push(`   ${item.url}`)
      return lines.join('\n')
    })
    .join('\n')
}
