// The plugin's worker: hears every chat's status change (`agent.status.changed`, which Orca also
// sends for bot chats), keeps the bot's other chats' starts and finishes, and once a batch is ready
// runs that bot's notice automation, whose result Orca shows in the bot's current Home chat.
import type { OrcaWorkerApi } from 'orca/worker'
import { randomBytes } from 'node:crypto'
import { handleLinkRequest, linkPath, startLinkServer } from './link-server'
import { DEFAULT_SETTINGS, Notifier, chatIdFromPaneKey, parseNameFragments, type Settings } from './notices'
import {
  CLI_NOT_FOUND,
  ChatDirectory,
  DEFAULT_RUN,
  automationDelivery,
  cliRunner,
  loadRuntimeCall,
  openChat,
  removeUnusedAutomations,
  orcaUrlOpener,
  resolveOrcaCli,
  runningChats,
  type AbortFlag,
  type RunConfig,
  type RuntimeCall
} from './orca'

export const DEFAULT_LINK_PORT = 47831

export type WorkerSettings = Settings & { linkPort: number; run: RunConfig }

const AGENT = /^[a-z][a-z0-9-]{0,31}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/
const EFFORT = /^[a-z]{1,16}$/

/** A text setting: trimmed; empty stays empty; anything that does not look like an id falls back. */
function idSetting(value: unknown, pattern: RegExp, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (text === '') return ''
  return pattern.test(text) ? text : fallback
}

export function readSettings(raw: Record<string, unknown>): WorkerSettings {
  const int = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
    announceStarts: typeof raw.announceStarts === 'boolean' ? raw.announceStarts : DEFAULT_SETTINGS.announceStarts,
    batchSeconds: int(raw.batchSeconds, DEFAULT_SETTINGS.batchSeconds, 30, 900),
    maxRunsPerBotPerHour: int(raw.maxRunsPerBotPerHour, DEFAULT_SETTINGS.maxRunsPerBotPerHour, 1, 20),
    botNameFragments: parseNameFragments(raw.botNameFilter),
    skipAutomationRuns:
      typeof raw.skipAutomationRuns === 'boolean' ? raw.skipAutomationRuns : DEFAULT_SETTINGS.skipAutomationRuns,
    linkPort: int(raw.linkPort, DEFAULT_LINK_PORT, 0, 65535),
    run: {
      agent: idSetting(raw.runAgent, AGENT, DEFAULT_RUN.agent),
      model: idSetting(raw.runModel, MODEL, DEFAULT_RUN.model),
      effort: idSetting(raw.runEffort, EFFORT, DEFAULT_RUN.effort)
    }
  }
}

/** The link server runs only while notices are on and a port is set. */
export function wantsLinkServer(settings: Pick<WorkerSettings, 'enabled' | 'linkPort'>): boolean {
  return settings.enabled && settings.linkPort > 0
}

let stopAll: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const cli = resolveOrcaCli()
  if (!cli) {
    orca.log(`작업 알림 is off: ${CLI_NOT_FOUND}`)
    return
  }
  const run = cliRunner(cli)
  const ours = new Set<string>()
  const directory = new ChatDirectory(run, ours)
  let settings = readSettings(await orca.settings.get())

  let token = await orca.storage.get('linkToken')
  if (typeof token !== 'string' || !/^[0-9a-f]{24}$/.test(token)) {
    token = randomBytes(12).toString('hex')
    await orca.storage.set('linkToken', token)
  }
  const linkToken = token

  let runtime: Promise<RuntimeCall | null> | null = null
  const openById = async (chatId: string) => {
    const info = await directory.lookup(chatId)
    const call = await (runtime ??= loadRuntimeCall(cli))
    if (!info || !call) throw new Error('cannot open')
    await openChat({ call, open: orcaUrlOpener(cli) }, { chatId, botId: info.botId })
  }
  const startServer = () =>
    wantsLinkServer(settings)
      ? startLinkServer(settings.linkPort, handleLinkRequest(linkToken, openById), (m) => orca.log(m))
      : null
  let server = startServer()
  const signal: AbortFlag = { aborted: false }

  const notifier = new Notifier({
    now: Date.now,
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms)
      return () => clearTimeout(handle)
    },
    lookup: (chatId) => directory.lookup(chatId),
    isOurs: (chatId) => ours.has(chatId),
    deliver: automationDelivery(run, ours, (m) => orca.log(m), { config: () => settings.run, signal }),
    settings: () => settings,
    linkFor: (chatId) =>
      server?.isListening() ? `http://127.0.0.1:${settings.linkPort}${linkPath(linkToken, chatId)}` : null,
    nonce: () => randomBytes(8).toString('hex'),
    log: (m) => orca.log(m)
  })

  try {
    for (const chat of await runningChats(run)) notifier.seed(chat.chatId, chat.state, chat.since)
  } catch (error) {
    orca.log(`could not read running chats: ${error instanceof Error ? error.message : String(error)}`)
  }

  const tidy = async () => {
    try {
      const removed = await removeUnusedAutomations(run, await directory.bots(), settings.botNameFragments)
      if (removed.length) orca.log(`removed unused notice automation: ${removed.join(', ')}`)
    } catch (error) {
      orca.log(`could not tidy automations: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  void tidy()

  const events = orca.events.on('agent.status.changed', async (payload) => {
    const chatId = chatIdFromPaneKey(payload.paneKey)
    if (!chatId) return
    await notifier.onStatus({ chatId, state: payload.state, at: payload.receivedAt, outcome: payload.mainAgent?.outcome })
  })

  const settingsWatch = orca.settings.onDidChange(() => {
    void orca.settings.get().then((raw) => {
      const before = settings
      settings = readSettings(raw)
      if (!settings.enabled) notifier.stop()
      if (settings.botNameFragments.join('|') !== before.botNameFragments.join('|')) void tidy()
      if (settings.linkPort !== before.linkPort || wantsLinkServer(settings) !== wantsLinkServer(before)) {
        server?.close()
        server = startServer()
      }
    })
  })

  stopAll = () => {
    signal.aborted = true
    events.dispose()
    settingsWatch.dispose()
    notifier.shutdown()
    server?.close()
    server = null
  }
  orca.log(
    `작업 알림 started (${settings.enabled ? 'on' : 'off'}; bots: ${settings.botNameFragments.length ? 'filtered' : 'all'}; ` +
      `starts: ${settings.announceStarts ? 'on' : 'off'}; automation runs: ${settings.skipAutomationRuns ? 'skipped' : 'announced'}; ` +
      `links: ${server ? 'on' : 'off'})`
  )
}

export function deactivate(): void {
  stopAll?.()
  stopAll = null
}
