import type { WaClient } from 'zapo-js'
import { config } from '../config'
import { isExtraOwner } from '../features/botstate'
import { log } from '../logger'
import { selfIds } from './client'
import { personId, userPart } from './message'

export interface GroupMeta {
  subject: string
  description: string
  admins: Set<string>
  participantCount: number
  /** user part -> preferred JID to act on (phone JID when known). */
  participants: Map<string, string>
  /** user part -> every id of that member (phone number and LID). */
  aliases: Map<string, string[]>
  /** user part -> canonical person id (phone number when known). */
  persons: Map<string, string>
  fetchedAt: number
}

const cache = new Map<string, GroupMeta>()
const TTL_MS = 10 * 60 * 1000

export async function groupMeta(client: WaClient, chat: string, fresh = false): Promise<GroupMeta | undefined> {
  const hit = cache.get(chat)
  if (hit && !fresh && Date.now() - hit.fetchedAt < TTL_MS) return hit
  try {
    const md = await client.group.queryGroupMetadata(chat)
    const admins = new Set<string>()
    const participants = new Map<string, string>()
    const aliases = new Map<string, string[]>()
    const persons = new Map<string, string>()
    for (const p of md.participants ?? []) {
      const ids = [p.jid, p.lid, p.phoneNumber].filter(Boolean) as string[]
      const all = [...new Set(ids.map(userPart))]
      const canonical = personId(p.phoneNumber ?? p.jid, p.lid ?? p.jid)
      for (const id of ids) {
        participants.set(userPart(id), p.jid)
        aliases.set(userPart(id), all)
        persons.set(userPart(id), canonical)
      }
      if (p.isAdmin || p.isSuperAdmin) for (const id of ids) admins.add(userPart(id))
    }
    const entry: GroupMeta = {
      subject: md.subject,
      description: md.desc ?? '',
      admins,
      participantCount: md.participants?.length ?? 0,
      participants,
      aliases,
      persons,
      fetchedAt: Date.now(),
    }
    cache.set(chat, entry)
    return entry
  } catch (err) {
    log.warn({ err, chat }, 'Could not fetch group metadata')
    return hit
  }
}

/** Forget cached metadata (after membership or admin changes). */
export function invalidateGroup(chat: string): void {
  cache.delete(chat)
}

/** Canonical person id of a group member, whatever form (LID or phone JID) the id came in. */
export async function personOf(client: WaClient, chat: string, jid: string): Promise<string> {
  const meta = await groupMeta(client, chat)
  return meta?.persons.get(userPart(jid)) ?? personId(jid)
}

/** Every id (phone number and LID) of a group member, for settings that must match either. */
export async function memberIds(client: WaClient, chat: string, target: string): Promise<string[]> {
  const meta = await groupMeta(client, chat)
  return meta?.aliases.get(userPart(target)) ?? [userPart(target)]
}

/** LIDs of the configured owners, resolved from their phone numbers once connected. */
const ownerLids = new Set<string>()

/**
 * Owners (and persona partners) are configured as phone numbers, but WhatsApp
 * often addresses people by LID. Resolve the LIDs once after connecting so
 * checks work whichever form a message arrives with.
 */
export async function resolveConfiguredLids(client: WaClient): Promise<void> {
  const phones = [...new Set([...config.bot.owners, ...config.persona.partners])].filter((n) => /^\d{8,}$/.test(n))
  if (!phones.length) return
  try {
    const results = await client.profile.getLidsByPhoneNumbers(phones)
    for (const r of results) {
      if (!r.lidJid) continue
      const phone = userPart(r.queriedJid)
      const lid = userPart(r.lidJid)
      if (config.bot.owners.has(phone)) ownerLids.add(lid)
      if (config.persona.partners.has(phone)) config.persona.partners.add(lid)
    }
    log.info({ owners: ownerLids.size }, 'Resolved owner/partner LIDs')
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'Could not resolve owner LIDs; owner checks rely on phone numbers only')
  }
}

/** BOT_OWNERS from .env (phone or resolved LID), or an owner added with /owner add. */
export function isOwner(...ids: Array<string | undefined | null>): boolean {
  return ids.some((id) => {
    if (!id) return false
    const user = userPart(id)
    return config.bot.owners.has(user) || ownerLids.has(user) || isExtraOwner(user)
  })
}

export async function isGroupAdmin(client: WaClient, chat: string, senderJid: string, senderAlt?: string): Promise<boolean> {
  if (isOwner(senderJid, senderAlt)) return true
  const m = await groupMeta(client, chat)
  const ids = [userPart(senderJid), userPart(senderAlt)].filter(Boolean)
  return Boolean(m && ids.some((id) => m.admins.has(id)))
}

export async function isBotAdmin(client: WaClient, chat: string): Promise<boolean> {
  const m = await groupMeta(client, chat)
  if (!m) return false
  return [...selfIds(client)].some((id) => m.admins.has(id))
}

export async function groupName(client: WaClient, chat: string): Promise<string> {
  return (await groupMeta(client, chat))?.subject ?? chat
}

export function isAllowedGroup(chat: string): boolean {
  return config.bot.allowedGroups.size === 0 || config.bot.allowedGroups.has(chat)
}
