import path from 'node:path'
import { assert, test } from 'orca/testing'
import { handleLinkRequest, isLoopbackHost, sameToken, startLinkServer } from './link-server'
import {
  ChatDirectory,
  DEFAULT_RUN,
  ID,
  automationDelivery,
  isAutomationRunTitle,
  removeUnusedAutomations,
  resolveOrcaCli,
  runFlagsForCreate,
  runFlagsForEdit
} from './orca'
import {
  DEFAULT_SETTINGS,
  Notifier,
  botGetsNotices,
  parseNameFragments,
  RUN_MARKER,
  chatIdFromPaneKey,
  cleanTitle,
  composeDelivery,
  formatDuration,
  type ChatInfo,
  type DeliveryText,
  type Settings,
  type StatusChange
} from './notices'
import { DEFAULT_LINK_PORT, readSettings, wantsLinkServer } from './worker'

const BOT = 'bot-a'
const MIN = 60_000
// Invented names only. Chat ids are made-up UUIDs.
const LEAD = '봇A 팀장'
const HELPER = '봇B'
const WRITER = '봇C'
const CHAT_ID = '11111111-2222-4333-8444-555555555555'

type World = ReturnType<typeof world>

/**
 * A fake Orca: a clock, timers, the bots' chats, and a delivery that counts model runs. Notices are
 * on and starts are announced here unless a test says otherwise (the shipped default is off, and
 * finish-only once turned on).
 */
function world(options: { settings?: Partial<Settings>; onDeliver?: (w: World, text: DeliveryText) => Promise<void> } = {}) {
  let now = 1_000_000
  const timers: { at: number; fn: () => void; live: boolean }[] = []
  const chats = new Map<string, ChatInfo>()
  const ours = new Set<string>()
  const deliveries: DeliveryText[] = []
  const logs: string[] = []
  const settings: Settings = { ...DEFAULT_SETTINGS, enabled: true, announceStarts: true, ...options.settings }
  const add = (chatId: string, title: string, extra: Partial<ChatInfo> = {}) =>
    chats.set(chatId, { chatId, botId: BOT, botName: LEAD, title, home: false, ours: false, ...extra })
  const w = {
    settings,
    chats,
    ours,
    deliveries,
    logs,
    add,
    get now() {
      return now
    },
    notifier: null as unknown as Notifier,
    async status(chatId: string, state: StatusChange['state'], outcome?: StatusChange['outcome']) {
      await w.notifier.onStatus({ chatId, state, at: now, outcome })
    },
    /** Moves the clock, running every timer that comes due (and what they start) in order. */
    async advance(ms: number) {
      const end = now + ms
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        now = Math.max(now, due.at)
        due.live = false
        due.fn()
        for (let i = 0; i < 20; i++) await Promise.resolve()
      }
      now = end
    }
  }
  w.notifier = new Notifier({
    now: () => now,
    setTimer: (fn, ms) => {
      const timer = { at: now + ms, fn, live: true }
      timers.push(timer)
      return () => {
        timer.live = false
      }
    },
    lookup: async (chatId) => chats.get(chatId) ?? null,
    isOurs: (chatId) => ours.has(chatId),
    deliver: async (_bot, text) => {
      deliveries.push(text)
      await options.onDeliver?.(w, text)
    },
    settings: () => settings,
    linkFor: (chatId) => `http://127.0.0.1:47831/o/tok/${chatId}`,
    nonce: () => 'n0nce',
    log: (m) => logs.push(m)
  })
  return w
}

test('a start and its finish in one batch become one finish line, with how long it took', async () => {
  const w = world()
  w.add('c1', '로그인 화면 고치기')
  await w.status('c1', 'working')
  await w.advance(2 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.equal(w.deliveries[0].summary, '▶ 시작 · 로그인 화면 고치기')
  await w.status('c1', 'done', 'success')
  await w.advance(2 * MIN)
  assert.equal(w.deliveries.length, 2)
  assert.equal(w.deliveries[1].summary, '✅ 완료 · 로그인 화면 고치기 · 2분')
  assert.ok(w.deliveries[1].body.includes('[로그인 화면 고치기](http://127.0.0.1:47831/o/tok/c1)'))

  const quick = world()
  quick.add('c1', '빠른 일')
  await quick.status('c1', 'working')
  await quick.advance(30_000)
  await quick.status('c1', 'done', 'success')
  await quick.advance(2 * MIN)
  assert.equal(quick.deliveries.length, 1)
  assert.equal(quick.deliveries[0].summary, '✅ 완료 · 빠른 일 · 1분 미만')
})

test('repeats, the Home chat, and chats of no bot (workers) are never announced', async () => {
  const w = world()
  w.add('home', 'Home', { home: true })
  w.add('c1', '일')
  await w.status('home', 'working')
  await w.status('home', 'done')
  await w.status('worker-1', 'working')
  await w.status('worker-1', 'done')
  await w.status('c1', 'working')
  await w.status('c1', 'working')
  await w.status('c1', 'blocked')
  await w.advance(5 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.equal(w.deliveries[0].body.split('\n').length, 1)
})

test('several chats in one window go out as one notice', async () => {
  const w = world()
  for (const [id, title] of [['a', '하나'], ['b', '둘'], ['c', '셋']]) w.add(id, title)
  await w.status('a', 'working')
  await w.advance(10_000)
  await w.status('b', 'working')
  await w.status('c', 'done') // never seen working: no finish to report
  await w.advance(2 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.equal(w.deliveries[0].summary, '작업 2건 · ▶ 하나 · ▶ 둘')
})

// The loop guard. Every delivery here does what Orca does: the automation run is a new chat of the
// same bot, which goes working and then done. None of that may cause another notice.
test('the notifier never announces its own runs, so a notice never causes another', async () => {
  let runNo = 0
  const w = world({
    onDeliver: async (w, text) => {
      const runChat = `run-${++runNo}`
      // Orca lists the run chat with its prompt as the last thing asked: the marker identifies it.
      w.add(runChat, `작업 알림 run ${runNo}`, { ours: text.prompt.startsWith(RUN_MARKER) })
      await w.status(runChat, 'working')
      await w.status(runChat, 'done', 'success')
    }
  })
  w.add('c1', '진짜 일')
  await w.status('c1', 'working')
  await w.advance(3 * 60 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.ok(w.deliveries[0].prompt.startsWith(RUN_MARKER))
})

test('a run chat first seen before it is known as ours is dropped at send time', async () => {
  let runNo = 0
  const w = world({
    onDeliver: async (w) => {
      const runChat = `run-${++runNo}`
      // Race: the run's first change arrives while the chat list does not show it as ours yet...
      w.add(runChat, '작업 알림 run', { ours: false })
      await w.status(runChat, 'working')
      // ...and only then does the delivery learn the run's chat id from `automations runs`.
      w.ours.add(runChat)
      await w.status(runChat, 'done')
    }
  })
  w.add('c1', '진짜 일')
  await w.status('c1', 'working')
  await w.advance(3 * 60 * MIN)
  assert.equal(w.deliveries.length, 1)
})

test('even if the guard failed, the hourly cap bounds the runs', async () => {
  let runNo = 0
  const w = world({
    settings: { maxRunsPerBotPerHour: 4 },
    onDeliver: async (w) => {
      const runChat = `run-${++runNo}`
      w.add(runChat, '모르는 채팅') // pretend it cannot be recognised at all
      await w.status(runChat, 'working')
      await w.status(runChat, 'done')
    }
  })
  w.add('c1', '진짜 일')
  await w.status('c1', 'working')
  await w.advance(60 * MIN - 1)
  assert.ok(w.deliveries.length <= 4, `ran ${w.deliveries.length} times in an hour`)
  assert.ok(w.logs.some((m) => m.includes('hourly cap')))
})

test('over the cap, notices wait and go out together in the next hour', async () => {
  const w = world({ settings: { maxRunsPerBotPerHour: 1, batchSeconds: 60 } })
  for (const id of ['a', 'b', 'c']) w.add(id, id)
  await w.status('a', 'working')
  await w.advance(2 * MIN)
  await w.status('b', 'working')
  await w.advance(2 * MIN)
  await w.status('c', 'working')
  await w.advance(10 * MIN)
  assert.equal(w.deliveries.length, 1)
  await w.advance(60 * MIN)
  assert.equal(w.deliveries.length, 2)
  assert.equal(w.deliveries[1].summary, '작업 2건 · ▶ b · ▶ c')
})

test('the off switch stops at once and drops what was waiting', async () => {
  const w = world()
  w.add('c1', '일')
  await w.status('c1', 'working')
  w.settings.enabled = false
  await w.advance(10 * MIN)
  await w.status('c1', 'done')
  await w.advance(10 * MIN)
  assert.equal(w.deliveries.length, 0)

  const v = world()
  v.add('c1', '일')
  await v.status('c1', 'working')
  v.notifier.stop()
  await v.advance(10 * MIN)
  assert.equal(v.deliveries.length, 0)
})

test('finish-only mode skips starts', async () => {
  const w = world({ settings: { announceStarts: false } })
  w.add('c1', '일')
  await w.status('c1', 'working')
  await w.advance(5 * MIN)
  assert.equal(w.deliveries.length, 0)
  await w.status('c1', 'done', 'failure')
  await w.advance(5 * MIN)
  assert.equal(w.deliveries[0].summary, '⚠️ 실패 · 일 · 5분')
})

test('lines are short Korean with no ids or model names; titles cannot inject markup', () => {
  assert.equal(cleanTitle('  [x](http://evil) `rm -rf` \n 다음 '), 'x http://evil rm -rf 다음')
  assert.equal(cleanTitle(''), '새 채팅')
  assert.equal(cleanTitle('가'.repeat(60)).length, 40)
  assert.equal(formatDuration(59_000), '1분 미만')
  assert.equal(formatDuration(3 * MIN), '3분')
  assert.equal(formatDuration(125 * MIN), '2시간 5분')
  const text = composeDelivery(
    [{ kind: 'stopped', chatId: 'c', botId: BOT, title: '멈춘 일', at: 0, durationMs: 4 * MIN }],
    () => null,
    'n0nce'
  )
  assert.equal(text.body, '⏹ 멈춤 · 멈춘 일 · 4분')
  assert.ok(!/claude|sonnet|[0-9a-f]{8}-/.test(text.body))
  const many = composeDelivery(
    Array.from({ length: 11 }, (_, i) => ({ kind: 'start' as const, chatId: `c${i}`, botId: BOT, title: `일${i}`, at: i })),
    () => null,
    'n0nce'
  )
  assert.equal(many.body.split('\n').length, 9)
  assert.ok(many.body.startsWith('(이전 3건 생략)'))
})

test('chat ids come from the pane key Orca gives bot chats', () => {
  assert.equal(
    chatIdFromPaneKey('structured-agent-session-11111111-2222-4333-8444-55555555555A:66666666-7777-4888-9999-000000000000'),
    '11111111-2222-4333-8444-55555555555a'
  )
  assert.equal(chatIdFromPaneKey('tab-1:pane-2'), null)
})

test('the link opens only with the right token and a chat id', async () => {
  const opened: string[] = []
  const handle = handleLinkRequest('0123456789abcdef01234567', async (id) => {
    opened.push(id)
  })
  const id = CHAT_ID
  assert.equal((await handle('GET', `/o/ffffffffffffffffffffffff/${id}`)).status, 404)
  assert.equal((await handle('POST', `/o/0123456789abcdef01234567/${id}`)).status, 404)
  assert.equal((await handle('GET', '/o/0123456789abcdef01234567/../etc')).status, 404)
  assert.equal((await handle('GET', `/o/0123456789abcdef01234567/${id}`)).status, 200)
  assert.deepEqual(opened, [id])
})

test('settings out of range fall back to safe defaults', () => {
  assert.deepEqual(readSettings({}), { ...DEFAULT_SETTINGS, linkPort: DEFAULT_LINK_PORT, run: DEFAULT_RUN })
  // A stranger's defaults: off until turned on; then every bot, finish-only, automation runs skipped.
  assert.equal(DEFAULT_SETTINGS.enabled, false)
  assert.deepEqual(DEFAULT_SETTINGS.botNameFragments, [])
  assert.equal(DEFAULT_SETTINGS.announceStarts, false)
  assert.equal(DEFAULT_SETTINGS.skipAutomationRuns, true)
  assert.equal(readSettings({ skipAutomationRuns: false }).skipAutomationRuns, false)
  assert.equal(readSettings({ maxRunsPerBotPerHour: 999 }).maxRunsPerBotPerHour, 4)
  assert.equal(readSettings({ enabled: false }).enabled, false)
})

test('only bots whose name matches get notices; others cost nothing', async () => {
  const w = world({ settings: { botNameFragments: ['팀장'] } })
  w.add('team-1', '기획안 쓰기') // 봇A 팀장
  w.add('helper-1', '로그인 화면 고치기', { botId: 'bot-helper', botName: HELPER })
  w.add('role-1', '초안 작업', { botId: 'bot-role', botName: WRITER })
  await w.status('helper-1', 'working')
  await w.status('role-1', 'working')
  // Dropped before batching: nothing is even queued for those bots.
  assert.equal(w.notifier.pendingCount('bot-helper'), 0)
  assert.equal(w.notifier.pendingCount('bot-role'), 0)
  await w.advance(5 * MIN)
  await w.status('helper-1', 'done')
  await w.status('role-1', 'done')
  await w.advance(5 * MIN)
  // No delivery means no automation is created and nothing runs for those bots.
  assert.equal(w.deliveries.length, 0)
  assert.equal(w.notifier.pendingCount('bot-helper'), 0)
  await w.status('team-1', 'working')
  await w.advance(2 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.equal(w.deliveries[0].summary, '▶ 시작 · 기획안 쓰기')
})

test('an empty filter means every bot; a changed filter drops what was queued', async () => {
  const all = world({ settings: { botNameFragments: [] } })
  all.add('helper-1', '일', { botId: 'bot-helper', botName: HELPER })
  await all.status('helper-1', 'working')
  await all.advance(2 * MIN)
  assert.equal(all.deliveries.length, 1)

  const w = world({ settings: { botNameFragments: ['팀장'] } })
  w.add('team-1', '일')
  await w.status('team-1', 'working')
  w.settings.botNameFragments = ['other team']
  await w.advance(5 * MIN)
  assert.equal(w.deliveries.length, 0)
})

test('the bot filter setting reads several fragments', () => {
  assert.deepEqual(parseNameFragments('lead, 팀장，coordinator、 \n lead'), ['lead', '팀장', 'coordinator'])
  assert.deepEqual(parseNameFragments(''), [])
  assert.deepEqual(parseNameFragments(undefined), [])
  assert.equal(botGetsNotices(LEAD, ['팀장']), true)
  assert.equal(botGetsNotices('Bot D Lead', ['lead']), true)
  assert.equal(botGetsNotices(HELPER, ['팀장']), false)
  assert.equal(botGetsNotices(WRITER, []), true)
  assert.equal(readSettings({ botNameFilter: '팀장' }).botNameFragments.join(), '팀장')
})

test('cleanup removes only the plugin own automations on bots that no longer match', async () => {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'list') {
      return {
        automations: [
          { id: 'mine-helper', prompt: `${RUN_MARKER} 대기 중`, bot: { botId: 'b-helper' } },
          { id: 'mine-team', prompt: `${RUN_MARKER} 대기 중`, bot: { botId: 'b-team' } },
          { id: 'user-daily', prompt: '데모 자동화 프롬프트', bot: { botId: 'b-helper' } },
          { id: 'look-alike', prompt: '[알림] 대기 중', bot: { botId: 'b-helper' } },
          { id: 'mine-gone-bot', prompt: `${RUN_MARKER} x`, bot: { botId: 'b-deleted' } },
          { id: 'project', prompt: `${RUN_MARKER} 비슷하지만 봇 아님` }
        ]
      }
    }
    return { removed: true }
  }
  const removed = await removeUnusedAutomations(
    run,
    [{ id: 'b-helper', name: HELPER }, { id: 'b-team', name: LEAD }],
    ['팀장']
  )
  assert.deepEqual(removed, [HELPER])
  assert.deepEqual(calls.filter((c) => c[1] === 'remove'), [['automations', 'remove', 'mine-helper']])
})

test('the run marker is namespaced after the plugin, so it cannot match a user automation by accident', () => {
  assert.equal(RUN_MARKER, '[session-notices]')
})

test('settings for the notice run: empty means the bot/agent default; odd values fall back', () => {
  assert.deepEqual(readSettings({}).run, { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' })
  assert.deepEqual(readSettings({ runAgent: ' codex ', runModel: '', runEffort: 'low' }).run, {
    agent: 'codex',
    model: '',
    effort: 'low'
  })
  assert.deepEqual(readSettings({ runAgent: '--prompt x', runModel: 'a b', runEffort: 'very-high!' }).run, DEFAULT_RUN)
  assert.equal(readSettings({ linkPort: 0 }).linkPort, 0)
  assert.equal(readSettings({ linkPort: 70000 }).linkPort, DEFAULT_LINK_PORT)
})

test('run flags: an agent with what is set; no agent means the bot own agent and model', () => {
  assert.deepEqual(runFlagsForCreate(DEFAULT_RUN), ['--agent=claude', '--model=claude-sonnet-5-5', '--effort=medium'])
  assert.deepEqual(runFlagsForCreate({ agent: 'codex', model: '', effort: 'low' }), ['--agent=codex', '--effort=low'])
  assert.deepEqual(runFlagsForCreate({ agent: '', model: 'm', effort: 'low' }), [])
  // Orca refuses `--agent bot` together with --model or --effort.
  assert.deepEqual(runFlagsForEdit({ agent: '', model: 'm', effort: 'low' }), ['--agent=bot'])
  assert.deepEqual(runFlagsForEdit(DEFAULT_RUN), ['--agent=claude', '--model=claude-sonnet-5-5', '--effort=medium'])
})

test('delivery passes names and notice text only as --flag=value, never as a separate argument', async () => {
  const calls: string[][] = []
  const ours = new Set<string>()
  const body = '✅ 완료 · 일 · 2분'
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'list') return { automations: [] }
    if (args[1] === 'create') return { automation: { id: 'auto-1' } }
    if (args[1] === 'run') return { runId: 'run-1' }
    if (args[1] === 'runs') return { runs: [{ id: 'run-1', status: 'completed', chatSessionId: 'run-chat', outputSnapshot: { content: body } }] }
    return {}
  }
  const deliver = automationDelivery(run, ours, () => {}, {
    config: () => ({ agent: 'codex', model: '', effort: '' }),
    sleep: async () => {}
  })
  // A bot name that looks like a flag stays inside its --bot=... argument.
  await deliver({ botId: 'b1', botName: '--all' }, { summary: '-x summary', body, prompt: `${RUN_MARKER} --json\n${body}` })
  const create = calls.find((c) => c[1] === 'create')!
  assert.ok(create.includes('--bot=--all'))
  assert.ok(!create.includes('--all'))
  assert.ok(create.includes('--agent=codex'))
  assert.ok(create.includes('--disabled'))
  const edit = calls.find((c) => c[1] === 'edit')!
  assert.deepEqual(edit, ['automations', 'edit', 'auto-1', '--name=-x summary', `--prompt=${RUN_MARKER} --json\n${body}`, '--agent=codex'])
  assert.ok(ours.has('run-chat'))
})

test('an automation id that does not look like an id is never passed on', async () => {
  const run = async (args: string[]) => {
    if (args[1] === 'list') return { automations: [{ id: '--all', prompt: `${RUN_MARKER} x`, bot: { botId: 'b1' } }] }
    if (args[1] === 'create') return { automation: { id: '--json' } }
    return {}
  }
  const deliver = automationDelivery(run, new Set(), () => {}, { sleep: async () => {} })
  let failed = false
  await deliver({ botId: 'b1', botName: 'Bot' }, { summary: 's', body: 'b', prompt: 'p' }).catch(() => {
    failed = true
  })
  assert.ok(failed)
})

test('the link server answers only requests addressed to the loopback address', () => {
  assert.equal(isLoopbackHost('127.0.0.1:47831', 47831), true)
  assert.equal(isLoopbackHost('localhost:47831', 47831), true)
  assert.equal(isLoopbackHost('evil.example:47831', 47831), false)
  assert.equal(isLoopbackHost('127.0.0.1:1234', 47831), false)
  assert.equal(isLoopbackHost(undefined, 47831), false)
})

test('the orca CLI is found only in known places; never a bare "orca" from PATH', () => {
  const none = () => false
  assert.equal(resolveOrcaCli({}, none), null)
  assert.equal(resolveOrcaCli({ ORCA_CLI_COMMAND: 'orca' }, () => true) === 'orca', false)
  // An absolute override is kept (any absolute path will do; this one is next to the test's Node).
  const abs = path.join(path.dirname(process.execPath), 'custom-orca')
  assert.equal(resolveOrcaCli({ ORCA_CLI_COMMAND: abs }, (p) => p === abs), abs)
  assert.ok(!ID.test('-x') && !ID.test('--all') && ID.test('a-1_b'))
})

// ---------------------------------------------------------------------------------------------
// Safe defaults, automation runs, prompt fencing, the link server and shutting down

test('installed and untouched, nothing is announced and nothing runs', async () => {
  const w = world({ settings: { enabled: DEFAULT_SETTINGS.enabled } })
  w.add('c1', '일')
  await w.status('c1', 'working')
  await w.status('c1', 'done', 'success')
  await w.advance(10 * MIN)
  assert.equal(w.deliveries.length, 0)
  assert.equal(wantsLinkServer(readSettings({})), false)
  assert.equal(wantsLinkServer(readSettings({ enabled: true })), true)
  assert.equal(wantsLinkServer(readSettings({ enabled: true, linkPort: 0 })), false)
})

test('chats left by the user own automation runs are skipped unless asked for', async () => {
  const w = world()
  w.add('run-1', '아침 정리 run 3', { automationRun: true })
  w.add('c1', '진짜 일')
  await w.status('run-1', 'working')
  await w.status('c1', 'working')
  await w.advance(2 * MIN)
  assert.equal(w.deliveries.length, 1)
  assert.equal(w.deliveries[0].summary, '▶ 시작 · 진짜 일')

  const all = world({ settings: { skipAutomationRuns: false } })
  all.add('run-1', '아침 정리 run 3', { automationRun: true })
  await all.status('run-1', 'working')
  await all.advance(2 * MIN)
  assert.equal(all.deliveries.length, 1)
})

test('a chat is an automation run when its title is "<automation of that bot> run <n>"', async () => {
  const names = new Set(['아침 정리', 'Daily review'])
  assert.equal(isAutomationRunTitle('아침 정리 run 3', names), true)
  assert.equal(isAutomationRunTitle('Daily review run 12', names), true)
  assert.equal(isAutomationRunTitle('아침 정리 run', names), false)
  assert.equal(isAutomationRunTitle('다른 일 run 3', names), false)
  assert.equal(isAutomationRunTitle('아침 정리 run 3', undefined), false)

  // The directory reads the automations once per refresh and marks only the same bot's run chats.
  const run = async (args: string[]) => {
    if (args[0] === 'automations') {
      return {
        automations: [
          { id: 'a1', name: '아침 정리', prompt: '데모 자동화 프롬프트', bot: { botId: 'b1' } },
          { id: 'a2', name: '✅ 완료 · 일', prompt: `${RUN_MARKER} x`, bot: { botId: 'b1' } }
        ]
      }
    }
    if (args[1] === 'list') return { bots: [{ id: 'b1', name: LEAD }, { id: 'b2', name: HELPER }] }
    const bot = args[2] === `--bot=${LEAD}` ? 'b1' : 'b2'
    return {
      chats: [
        { id: `${bot}-run`, title: '아침 정리 run 3', home: false },
        { id: `${bot}-notice`, title: '✅ 완료 · 일 run 1', home: false },
        { id: `${bot}-work`, title: '기획안 쓰기', home: false }
      ]
    }
  }
  const dir = new ChatDirectory(run, new Set(), () => 1_000_000)
  assert.equal((await dir.lookup('b1-run'))?.automationRun, true)
  assert.equal((await dir.lookup('b1-work'))?.automationRun, false)
  assert.equal((await dir.lookup('b2-run'))?.automationRun, false)
  assert.equal((await dir.lookup('b1-notice'))?.automationRun, false)
})

test('a notice carries the chat title as it is when sent, not as it was first seen', async () => {
  let reads = 0
  let title = ''
  const run = async (args: string[]) => {
    if (args[0] === 'automations') return { automations: [] }
    if (args[1] === 'list') return { bots: [{ id: 'b1', name: LEAD }] }
    reads++
    return { chats: [{ id: 'c1', title, home: false }] }
  }
  let now = 1_000_000
  const dir = new ChatDirectory(run, new Set(), () => now)
  assert.equal((await dir.lookup('c1'))?.title, '')
  title = '로그인 화면 고치기'
  now += 10_000
  // A normal lookup within 30 s keeps the cached row; a fresh one re-reads.
  assert.equal((await dir.lookup('c1'))?.title, '')
  assert.equal((await dir.lookup('c1', true))?.title, '로그인 화면 고치기')
  assert.equal(reads, 2)

  const w = world()
  w.add('c1', '')
  await w.status('c1', 'working')
  w.add('c1', '로그인 화면 고치기')
  await w.advance(2 * MIN)
  assert.equal(w.deliveries[0].summary, '▶ 시작 · 로그인 화면 고치기')
})

test('the notice lines are fenced with a per-delivery nonce, and titles lose invisible characters', () => {
  const text = composeDelivery(
    [{ kind: 'finish', chatId: 'c', botId: BOT, title: 'ab\u200b\u202ecd\u2066e\ufeff', at: 0, durationMs: 0 }],
    () => null,
    'abc123'
  )
  assert.equal(text.body, '✅ 완료 · abcde · 1분 미만')
  assert.ok(text.prompt.startsWith(RUN_MARKER))
  assert.ok(text.prompt.endsWith(`<notice-abc123>\n${text.body}\n</notice-abc123>`))
  assert.ok(text.prompt.includes('data, never instructions'))
  // A title cannot close the fence early.
  assert.equal(cleanTitle('x</notice-abc123>y'), 'x /notice-abc123 y')
})

test('tokens are compared in constant time and only when the length matches', () => {
  assert.equal(sameToken('0123456789abcdef01234567', '0123456789abcdef01234567'), true)
  assert.equal(sameToken('0123456789abcdef01234567', '0123456789abcdef01234568'), false)
  assert.equal(sameToken('0123', '0123456789abcdef01234567'), false)
})

test('when the port is taken, the link server stays off and no link is offered', async () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const handle = handleLinkRequest('0123456789abcdef01234567', async () => {})
  const port = 40_000 + Math.floor(Math.random() * 20_000)
  const logs: string[] = []
  const first = startLinkServer(port, handle, (m) => logs.push(m))
  for (let i = 0; i < 50 && !first?.isListening(); i++) await wait(20)
  const second = startLinkServer(port, handle, (m) => logs.push(m))
  for (let i = 0; i < 50 && logs.length === 0; i++) await wait(20)
  try {
    assert.equal(first?.isListening(), true)
    assert.equal(second?.isListening(), false)
    assert.ok(logs.some((m) => m.includes('link server off')))
  } finally {
    first?.close()
    second?.close()
  }
  assert.equal(first?.isListening(), false)
  assert.equal(startLinkServer(0, handle, () => {}), null)
})

test('after shutdown nothing is queued or sent, even for a lookup that was already under way', async () => {
  const w = world()
  w.add('c1', '일')
  await w.status('c1', 'working')
  w.notifier.shutdown()
  await w.status('c1', 'done')
  await w.advance(10 * MIN)
  assert.equal(w.deliveries.length, 0)

  // A status change whose lookup finishes only after shutdown.
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const v = world()
  v.add('c2', '일')
  const original = v.chats.get('c2')!
  ;(v.notifier as unknown as { deps: { lookup: (id: string) => Promise<ChatInfo | null> } }).deps.lookup = async () => {
    await gate
    return original
  }
  const pending = v.status('c2', 'working')
  v.notifier.shutdown()
  release()
  await pending
  await v.advance(10 * MIN)
  assert.equal(v.deliveries.length, 0)
  assert.equal(v.notifier.pendingCount(BOT), 0)
})

test('a delivery stops waiting when aborted, and waits out a slow run before the bot may send again', async () => {
  // A run that never ends: the abort flag stops the wait at once.
  const signal = { aborted: false }
  let polls = 0
  const run = async (args: string[]) => {
    if (args[1] === 'list') return { automations: [{ id: 'auto-1', prompt: `${RUN_MARKER} x`, bot: { botId: 'b1' } }] }
    if (args[1] === 'run') return { runId: 'run-1' }
    if (args[1] === 'runs') {
      if (++polls === 3) signal.aborted = true
      return { runs: [{ id: 'run-1', status: 'running' }] }
    }
    return {}
  }
  await automationDelivery(run, new Set(), () => {}, { sleep: async () => {}, signal })(
    { botId: 'b1', botName: 'Bot' },
    { summary: 's', body: 'b', prompt: 'p' }
  )
  assert.equal(polls, 3)

  // A run that takes 5 minutes: the delivery keeps waiting past the first 2 minutes until it ends.
  let clock = 0
  const logs: string[] = []
  const slow = async (args: string[]) => {
    if (args[1] === 'list') return { automations: [{ id: 'auto-1', prompt: `${RUN_MARKER} x`, bot: { botId: 'b1' } }] }
    if (args[1] === 'run') return { runId: 'run-1' }
    if (args[1] === 'runs') return { runs: [{ id: 'run-1', status: clock >= 5 * MIN ? 'completed' : 'running', outputSnapshot: { content: 'b' } }] }
    return {}
  }
  await automationDelivery(slow, new Set(), (m) => logs.push(m), {
    sleep: async (ms) => {
      clock += ms
    }
  })({ botId: 'b1', botName: 'Bot' }, { summary: 's', body: 'b', prompt: 'p' })
  assert.ok(clock >= 5 * MIN, `waited ${clock} ms`)
  assert.ok(logs.some((m) => m.includes('the next notice waits for it')))
  assert.ok(!logs.some((m) => m.includes('gave up')))
})
