import qrcode from 'qrcode-terminal'
import { createPinoLogger, createStore, WaClient } from 'zapo-js'
import { createSqliteStore } from '@zapo-js/store-sqlite'
import { createMediaProcessor } from '@zapo-js/media-utils'
import { FFMPEG, FFPROBE } from '../media/bin'
import { config } from '../config'
import { log } from '../logger'
import { userPart } from './message'

const MAX_RECONNECT_ATTEMPTS = 12

/** Disconnects that a reconnect cannot fix (see zapo's errors guide). */
const FATAL_REASONS = new Set([
  'stream_error_replaced',
  'stream_error_device_removed',
  'stream_error_force_logout',
  'failure_not_authorized',
  'failure_banned',
  'failure_locked',
  'failure_bad_user_agent',
  'primary_identity_key_change',
])

export async function createWaClient(): Promise<WaClient> {
  const waLogger = await createPinoLogger({ level: (process.env.WA_LOG_LEVEL as 'warn') || 'warn', pretty: true })

  const store = createStore({
    backends: {
      sqlite: createSqliteStore({ path: config.paths.waStore, driver: 'auto' }),
    },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'sqlite',
      threads: 'sqlite',
      contacts: 'sqlite',
    },
  })

  const client = new WaClient(
    {
      store,
      sessionId: config.wa.sessionId,
      // The bot archives live traffic only; skip the large initial history download.
      history: { enabled: false },
      recoverFromClientTooOld: true,
      // Keep link previews off the private network.
      linkPreview: { allowPrivateHosts: false },
      // Thumbnails, dimensions and voice-note waveforms for media the bot sends.
      media: {
        processor: createMediaProcessor({ ffmpegPath: FFMPEG, ffprobePath: FFPROBE }),
        generateThumbnail: true,
        generateWaveform: true,
        normalizeVoiceNote: true,
      },
    },
    waLogger,
  )

  client.on('auth_qr', ({ qr, ttlMs }) => {
    if (config.wa.pairPhone) return
    log.info(`Scan this QR in WhatsApp > Linked devices (valid ${Math.round(ttlMs / 1000)}s)`)
    qrcode.generate(qr, { small: true })
  })

  client.on('auth_pairing_required', async () => {
    if (!config.wa.pairPhone) return
    try {
      const code = await client.auth.requestPairingCode(config.wa.pairPhone)
      log.info(`Pairing code: ${code}  (WhatsApp > Linked devices > Link with phone number)`)
    } catch (err) {
      log.error({ err }, 'Could not request a pairing code')
    }
  })

  client.on('auth_paired', ({ credentials }) => log.info(`Paired as ${credentials.meJid}`))

  let attempt = 0
  client.on('connection', (event) => {
    if (event.status === 'open') {
      attempt = 0
      log.info('WhatsApp connected')
      return
    }
    log.warn({ reason: event.reason, code: event.code }, 'WhatsApp connection closed')
    if (event.isLogout) {
      log.error('Device was unlinked. Delete the WA state file and pair again.')
      process.exit(1)
    }
    if (event.reason === 'client_disconnected') return
    if (FATAL_REASONS.has(String(event.reason))) {
      log.error({ reason: event.reason }, 'Fatal WhatsApp disconnect (replaced by another session, banned, locked or unauthorized); not reconnecting')
      process.exit(1)
    }
    void reconnect()
  })

  async function reconnect(): Promise<void> {
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      log.error(`Giving up after ${attempt} reconnect attempts`)
      process.exit(1)
      return
    }
    const delayMs = Math.min(60_000, 1_000 * 2 ** attempt)
    attempt += 1
    log.info(`Reconnecting in ${delayMs}ms (attempt ${attempt})`)
    await new Promise((r) => setTimeout(r, delayMs))
    try {
      await client.connect()
    } catch (err) {
      log.error({ err }, 'Reconnect failed')
      void reconnect()
    }
  }

  return client
}

/** The bot's own identities (phone JID user part and LID user part) for mention checks. */
export function selfIds(client: WaClient): Set<string> {
  const creds = client.getCredentials()
  return new Set([userPart(creds?.meJid), userPart(creds?.meLid)].filter(Boolean))
}
