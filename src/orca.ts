// Everything that talks to Orca: the `orca` CLI (documented commands only) for bots, chats and
// automations, and Orca's own CLI runtime client for the calls that open a chat.
//
// Every CLI call goes through `execFile` with an argument array and no shell. Text that comes from
// people or models (bot names, chat titles, notice text) is only ever passed as `--flag=value`, so
// it can never be read as another flag, and ids are checked against `ID` before they are passed.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { RUN_MARKER, botGetsNotices, type AgentState, type ChatInfo, type DeliveryText } from './notices'

const CLI_TIMEOUT_MS = 30_000

export type RunCli = (args: string[]) => Promise<unknown>

/**
 * Finds the `orca` executable: an absolute ORCA_CLI_COMMAND, next to the running app, or the default
 * install. Answers null when none exists: the plugin then stays off and says so, rather than running
 * whatever `orca` happens to be first on PATH.
 */
export function resolveOrcaCli(
  env: Record<string, string | undefined> = process.env,
  exists: (p: string) => boolean = existsSync
): string | null {
  const exe = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const candidates: string[] = []
  if (env.ORCA_CLI_COMMAND && path.isAbsolute(env.ORCA_CLI_COMMAND)) candidates.push(env.ORCA_CLI_COMMAND)
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'bin', exe))
  candidates.push(path.join(path.dirname(process.execPath), 'resources', 'bin', exe))
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', exe))
  }
  if (process.platform === 'darwin') candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  for (const candidate of candidates) if (exists(candidate)) return candidate
  return null
}

export const CLI_NOT_FOUND =
  'could not find the orca CLI in the Orca install; set ORCA_CLI_COMMAND to its absolute path and restart the plugin'

/** Runs `orca <args> --json` as nobody's chat and answers its `result`, or throws its message. */
export function cliRunner(cli: string): RunCli {
  const env = { ...process.env }
  // Without this, commands would act as whichever chat launched Orca's plugin host.
  delete env.ORCA_AGENT_SESSION_ID
  // Node options meant for the plugin host must not load code into the CLI.
  delete env.NODE_OPTIONS
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        cli,
        [...args, '--json'],
        { timeout: CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env },
        (error, stdout, stderr) => {
          let parsed: { ok?: boolean; result?: unknown; error?: { message?: string } } | null = null
          try {
            parsed = JSON.parse(stdout)
          } catch {
            parsed = null
          }
          if (parsed?.ok) return resolve(parsed.result)
          reject(new Error(parsed?.error?.message || (stderr || '').trim() || (error ? error.message : 'orca CLI failed')))
        }
      )
    })
}

// ---------------------------------------------------------------------------------------------
// Bots and chats

type CliBot = { id?: unknown; name?: unknown }
type CliChat = { id?: unknown; title?: unknown; home?: unknown; closed?: unknown; lastAsked?: unknown }

/** An id as Orca prints it. It never starts with "-", so it can be passed on without being read as a flag. */
export const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/
const FRESH_MS = 30_000
const MIN_REFRESH_GAP_MS = 3_000

/** Every bot's chats, read with `orca bot list` and `orca bot chats`, cached briefly. */
export class ChatDirectory {
  private chats = new Map<string, ChatInfo>()
  private readAt = 0
  private reading: Promise<void> | null = null

  constructor(
    private readonly run: RunCli,
    private readonly ours: Set<string>,
    private readonly now: () => number = Date.now
  ) {}

  async lookup(chatId: string, fresh = false): Promise<ChatInfo | null> {
    const known = this.chats.get(chatId)
    const age = this.now() - this.readAt
    if (known && age < (fresh ? MIN_REFRESH_GAP_MS : FRESH_MS)) return known
    if (age >= MIN_REFRESH_GAP_MS) await this.refresh()
    return this.chats.get(chatId) ?? null
  }

  /** All bots, for making sure each has its notice automation. */
  async bots(): Promise<{ id: string; name: string }[]> {
    const listed = (await this.run(['bot', 'list'])) as { bots?: CliBot[] } | null
    return (listed?.bots ?? []).flatMap((bot) =>
      typeof bot.id === 'string' && ID.test(bot.id) && typeof bot.name === 'string' && bot.name
        ? [{ id: bot.id, name: bot.name }]
        : []
    )
  }

  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => {
      this.reading = null
    })
    return this.reading
  }

  private async read(): Promise<void> {
    const next = new Map<string, ChatInfo>()
    const runNames = await this.automationNames()
    for (const bot of await this.bots()) {
      try {
        const answer = (await this.run(['bot', 'chats', `--bot=${bot.name}`])) as { chats?: CliChat[] } | null
        for (const chat of answer?.chats ?? []) {
          if (typeof chat.id !== 'string' || !ID.test(chat.id)) continue
          const ours = typeof chat.lastAsked === 'string' && chat.lastAsked.startsWith(RUN_MARKER)
          if (ours) this.ours.add(chat.id)
          next.set(chat.id, {
            chatId: chat.id,
            botId: bot.id,
            botName: bot.name,
            title: typeof chat.title === 'string' ? chat.title : '',
            home: chat.home === true,
            ours: ours || this.ours.has(chat.id),
            automationRun: isAutomationRunTitle(chat.title, runNames.get(bot.id))
          })
        }
      } catch {
        // Keep what this bot had: one unreachable bot must not hide the others.
        for (const info of this.chats.values()) if (info.botId === bot.id) next.set(info.chatId, info)
      }
    }
    this.chats = next
    this.readAt = this.now()
  }

  /** The names of each bot's automations other than ours, by bot id (empty when unreadable). */
  private async automationNames(): Promise<Map<string, Set<string>>> {
    const names = new Map<string, Set<string>>()
    try {
      const listed = (await this.run(['automations', 'list'])) as { automations?: CliAutomation[] } | null
      for (const a of listed?.automations ?? []) {
        const botId = a.bot?.botId
        if (typeof botId !== 'string' || typeof a.name !== 'string' || !a.name.trim()) continue
        if (typeof a.prompt === 'string' && a.prompt.startsWith(RUN_MARKER)) continue
        let set = names.get(botId)
        if (!set) names.set(botId, (set = new Set()))
        set.add(a.name.trim())
      }
    } catch {
      // Without the list no chat is taken for an automation run: it is announced like any other.
    }
    return names
  }
}

/**
 * Orca titles the chat an automation run leaves "<automation name> run <n>". A chat counts as such a
 * run when its title has that form for an automation of the same bot.
 */
export function isAutomationRunTitle(title: unknown, automationNames: ReadonlySet<string> | undefined): boolean {
  if (typeof title !== 'string' || !automationNames?.size) return false
  const match = /^(.*\S) run \d+$/.exec(title.trim())
  return !!match && automationNames.has(match[1])
}

/** Chats that are running now, so a turn already running at start-up still gets its finish. */
export async function runningChats(run: RunCli): Promise<{ chatId: string; state: AgentState; since: number }[]> {
  const answer = (await run(['agent', 'list'])) as {
    agents?: { orcaSessionId?: unknown; kind?: unknown; state?: unknown; updatedAt?: unknown }[]
  } | null
  return (answer?.agents ?? []).flatMap((row) =>
    row.kind === 'chat' &&
    typeof row.orcaSessionId === 'string' &&
    (row.state === 'working' || row.state === 'blocked' || row.state === 'waiting' || row.state === 'done')
      ? [{ chatId: row.orcaSessionId, state: row.state, since: typeof row.updatedAt === 'number' ? row.updatedAt : Date.now() }]
      : []
  )
}

// ---------------------------------------------------------------------------------------------
// Delivery: one bot automation per bot, run by hand with the notice as its prompt

export const AUTOMATION_NAME = '작업 알림'

/**
 * Which agent, model and effort the notice runs use. An empty agent means the bot's own agent and
 * model (Orca refuses a model or effort with it, so those are then ignored); an empty model or
 * effort means that agent's default.
 */
export type RunConfig = { agent: string; model: string; effort: string }

export const DEFAULT_RUN: RunConfig = { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }

/** The flags that pick the run's agent, model and effort when the automation is created. */
export function runFlagsForCreate(config: RunConfig): string[] {
  if (!config.agent) return []
  const flags = [`--agent=${config.agent}`]
  if (config.model) flags.push(`--model=${config.model}`)
  if (config.effort) flags.push(`--effort=${config.effort}`)
  return flags
}

/**
 * The same, for `automations edit`, sent with every notice so a changed setting applies to the next
 * one. `--agent` resets the run to that agent's defaults, then the model and effort, when set,
 * override them; `--agent=bot` goes back to the bot's own agent and model.
 */
export function runFlagsForEdit(config: RunConfig): string[] {
  return config.agent ? runFlagsForCreate(config) : ['--agent=bot']
}

type CliAutomation = { id?: unknown; name?: unknown; prompt?: unknown; bot?: { botId?: unknown } | null }
type CliRun = { id?: unknown; status?: unknown; chatSessionId?: unknown; outputSnapshot?: { content?: unknown } | null }

const RUN_POLL_MS = 1_500
const RUN_WAIT_MS = 120_000
/** After RUN_WAIT_MS, a run that is still going is checked this often, so the bot never runs two at once. */
const RUN_SLOW_POLL_MS = 15_000
/** A run still going after this long is given up on (logged), and the bot may send again. */
const RUN_GIVE_UP_MS = 30 * 60_000

/** Set `aborted` to stop a delivery's waiting at once (the worker is going away). */
export type AbortFlag = { aborted: boolean }

export type Sleep = (ms: number) => Promise<void>
const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Finds the bot's notice automation (its prompt starts with the marker), creating it if missing. */
export async function ensureAutomation(
  run: RunCli,
  bot: { botId: string; botName: string },
  config: RunConfig = DEFAULT_RUN
): Promise<string> {
  const listed = (await run(['automations', 'list'])) as { automations?: CliAutomation[] } | null
  const found = (listed?.automations ?? []).find(
    (a) =>
      a.bot?.botId === bot.botId &&
      typeof a.id === 'string' &&
      ID.test(a.id) &&
      typeof a.prompt === 'string' &&
      a.prompt.startsWith(RUN_MARKER)
  )
  if (typeof found?.id === 'string') return found.id
  const created = (await run([
    'automations', 'create',
    `--bot=${bot.botName}`,
    `--name=${AUTOMATION_NAME}`,
    // Never due: it is off, and only this plugin starts it, by hand.
    '--trigger', 'weekly', '--day', '0', '--time', '03:00', '--disabled',
    ...runFlagsForCreate(config),
    '--runs-in', 'new', '--results-to', 'chat',
    `--prompt=${RUN_MARKER} 대기 중 (waiting)`
  ])) as { automation?: { id?: unknown } } | null
  const id = created?.automation?.id
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('could not create the notice automation')
  return id
}

/**
 * Removes this plugin's own notice automations (prompt starts with the marker) on bots that no
 * longer get notices. Any other automation, and any automation of a bot Orca no longer lists, is
 * left alone. Answers the names of the bots whose automation was removed.
 */
export async function removeUnusedAutomations(
  run: RunCli,
  bots: readonly { id: string; name: string }[],
  fragments: readonly string[]
): Promise<string[]> {
  const listed = (await run(['automations', 'list'])) as { automations?: CliAutomation[] } | null
  const removed: string[] = []
  for (const automation of listed?.automations ?? []) {
    if (typeof automation.id !== 'string' || !ID.test(automation.id) || typeof automation.prompt !== 'string') continue
    if (!automation.prompt.startsWith(RUN_MARKER)) continue
    const bot = bots.find((b) => b.id === automation.bot?.botId)
    if (!bot || botGetsNotices(bot.name, fragments)) continue
    await run(['automations', 'remove', automation.id])
    removed.push(bot.name)
  }
  return removed
}

/**
 * Sends one notice: names the automation after the summary (the line the Home chat shows folded),
 * sets the prompt, runs it once, learns the run's chat id (so its own status changes are ignored)
 * and waits for it to end, so one bot never has two runs at once.
 */
export function automationDelivery(
  run: RunCli,
  ours: Set<string>,
  log: (m: string) => void,
  options: { config?: () => RunConfig; sleep?: Sleep; signal?: AbortFlag } = {}
) {
  const config = options.config ?? (() => DEFAULT_RUN)
  const sleep = options.sleep ?? realSleep
  const signal = options.signal ?? { aborted: false }
  return async (bot: { botId: string; botName: string }, text: DeliveryText): Promise<void> => {
    const runConfig = config()
    const id = await ensureAutomation(run, bot, runConfig)
    await run(['automations', 'edit', id, `--name=${text.summary}`, `--prompt=${text.prompt}`, ...runFlagsForEdit(runConfig)])
    if (signal.aborted) return
    const started = (await run(['automations', 'run', id])) as { runId?: unknown } | null
    const runId = typeof started?.runId === 'string' ? started.runId : null
    if (!runId) throw new Error('the run did not start')
    let waited = 0
    let warned = false
    while (!signal.aborted && waited < RUN_GIVE_UP_MS) {
      const runs = (await run(['automations', 'runs', `--id=${id}`])) as { runs?: CliRun[] } | null
      const row = (runs?.runs ?? []).find((r) => r.id === runId)
      if (typeof row?.chatSessionId === 'string') ours.add(row.chatSessionId)
      if (row && row.status !== 'pending' && row.status !== 'dispatched' && row.status !== 'running') {
        const said = typeof row.outputSnapshot?.content === 'string' ? row.outputSnapshot.content.trim() : ''
        if (row.status !== 'completed') log(`${bot.botName}: run ended ${String(row.status)}`)
        else if (said !== text.body) log(`${bot.botName}: the run did not repeat the notice exactly`)
        return
      }
      if (waited >= RUN_WAIT_MS && !warned) {
        warned = true
        log(`${bot.botName}: run still going after ${RUN_WAIT_MS / 1000}s; the next notice waits for it`)
      }
      const step = waited < RUN_WAIT_MS ? RUN_POLL_MS : RUN_SLOW_POLL_MS
      await sleep(step)
      waited += step
    }
    if (!signal.aborted) log(`${bot.botName}: gave up waiting for the run after ${RUN_GIVE_UP_MS / 60_000} min`)
  }
}

// ---------------------------------------------------------------------------------------------
// Opening a chat (for the link)

export type RuntimeCall = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** Orca's own CLI runtime client, loaded from the installed app; null when this Orca has none. */
export async function loadRuntimeCall(cli: string): Promise<RuntimeCall | null> {
  const resources = path.dirname(path.dirname(cli))
  const file = path.join(resources, 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  if (!existsSync(file)) return null
  try {
    const url = new URL(`file:///${file.replace(/\\/g, '/').replace(/^\/+/, '')}`).href
    const mod = (await import(url)) as { RuntimeClient?: RuntimeClientClass; default?: { RuntimeClient?: RuntimeClientClass } }
    const Client = mod.RuntimeClient ?? mod.default?.RuntimeClient
    if (typeof Client !== 'function') return null
    const client = new Client(undefined, 20_000, null, null)
    return async (method, params) => ((await client.call(method, params)) as { result?: unknown })?.result
  } catch {
    return null
  }
}

type RuntimeClientClass = new (
  userDataPath: undefined,
  timeoutMs: number,
  pairingCode: null,
  environment: null
) => { call(method: string, params: Record<string, unknown>): Promise<unknown> }

/** Hands an orca:// link to the running Orca (a second launch passes it on and exits). */
export function orcaUrlOpener(cli: string): (url: string) => Promise<void> {
  return (url) =>
    new Promise((resolve) => {
      const file =
        process.platform === 'win32'
          ? path.join(path.dirname(path.dirname(path.dirname(cli))), 'Orca.exe')
          : process.platform === 'darwin'
            ? 'open'
            : 'xdg-open'
      // Orca's Node processes set ELECTRON_RUN_AS_NODE; inherited, Orca.exe would start as plain
      // Node and treat the link as a script instead of passing it to the open window.
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.ORCA_AGENT_SESSION_ID
      execFile(file, [url], { timeout: 15_000, windowsHide: true, env }, () => resolve())
    })
}

/**
 * Shows one chat: reopens its tab if needed, brings its bot's workspace up, selects the tab, and
 * reads the window back to confirm. The bot link ends by showing the bot's Home chat, and the window
 * silently ignores a tab request for a workspace that is not on screen, so the tab is chosen only
 * after the workspace is shown and its active tab has stopped changing, then checked and retried once.
 */
export async function openChat(
  deps: { call: RuntimeCall; open: (url: string) => Promise<void>; sleep?: Sleep; now?: () => number },
  chat: { chatId: string; botId: string }
): Promise<void> {
  const sleep = deps.sleep ?? realSleep
  const now = deps.now ?? Date.now
  const call = deps.call
  const revealed = (await call('agentSession.reveal', { sessionId: chat.chatId })) as {
    ok?: unknown
    workspaceId?: unknown
  } | null
  if (revealed?.ok !== true || typeof revealed.workspaceId !== 'string') throw new Error('chat not found')
  const worktree = revealed.workspaceId
  const shown = async () => {
    const ps = (await call('worktree.ps', {})) as { worktrees?: { worktreeId?: unknown; isActive?: unknown }[] } | null
    return (ps?.worktrees ?? []).some((row) => row.worktreeId === worktree && row.isActive === true)
  }
  const tabs = async () =>
    (await call('session.tabs.list', { worktree })) as {
      activeTabId?: unknown
      tabs?: { id?: unknown; type?: unknown; sessionId?: unknown }[]
    } | null
  const waitFor = async (ok: () => Promise<boolean>, ms: number) => {
    for (const end = now() + ms; now() < end; await sleep(200)) if (await ok()) return true
    return ok()
  }

  if (!(await shown())) {
    await deps.open(`orca://bot/${chat.botId}`)
    if (!(await waitFor(shown, 15_000))) throw new Error('workspace did not come up')
    // Let the link finish choosing its own tab (the Home chat) before choosing ours.
    let last = (await tabs())?.activeTabId
    let stableSince = now()
    for (const end = now() + 4_000; now() < end && now() - stableSince < 700; ) {
      await sleep(200)
      const active = (await tabs())?.activeTabId
      if (active !== last) {
        last = active
        stableSince = now()
      }
    }
  }
  const tab = ((await tabs())?.tabs ?? []).find((t) => t.type === 'agent-session' && t.sessionId === chat.chatId)
  if (!tab || typeof tab.id !== 'string') throw new Error('chat tab not found')
  const tabId = tab.id
  const showing = async () => (await shown()) && (await tabs())?.activeTabId === tabId
  for (let attempt = 0; attempt < 2; attempt++) {
    await call('session.tabs.activate', { worktree, tabId, navigation: 'host' })
    if ((await waitFor(showing, 3_000)) && (await sleep(800), await showing())) return
  }
  throw new Error('the window did not switch')
}
