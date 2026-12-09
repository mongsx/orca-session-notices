// Live check against the running Orca: switches what the window shows. Skipped unless
// NOTICES_E2E_OPEN="<chat id>,<bot id>;<back chat id>,<back bot id>" is set. It prints only how
// long each switch took, never chat titles or text.
import { assert, test } from 'orca/testing'
import { handleLinkRequest } from './link-server'
import { loadRuntimeCall, openChat, orcaUrlOpener, resolveOrcaCli } from './orca'

test('a link request opens the chat in Orca, then returns to where you were (NOTICES_E2E_OPEN)', async () => {
  const spec = process.env.NOTICES_E2E_OPEN
  if (!spec) {
    console.log('skipped: set NOTICES_E2E_OPEN="<chat id>,<bot id>;<back chat id>,<back bot id>" to switch the real Orca window')
    return
  }
  const [[chatId, botId], [backChat, backBot]] = spec.split(';').map((pair: string) => pair.split(','))
  const cli = resolveOrcaCli()
  assert.ok(cli, 'orca CLI')
  if (!cli) return
  const call = await loadRuntimeCall(cli)
  assert.ok(call, 'runtime client')
  const bots = new Map([[chatId, botId], [backChat, backBot]])
  const token = 'abcdefabcdefabcdefabcdef'
  const handle = handleLinkRequest(token, (id) => openChat({ call: call!, open: orcaUrlOpener(cli) }, { chatId: id, botId: bots.get(id)! }))
  const t0 = Date.now()
  const there = await handle('GET', `/o/${token}/${chatId}`)
  const tookThere = Date.now() - t0
  const t1 = Date.now()
  const back = await handle('GET', `/o/${token}/${backChat}`)
  console.log(`there: ${there.status} (${tookThere}ms); back: ${back.status} (${Date.now() - t1}ms)`)
  assert.ok(there.body.includes('열었어요'))
  assert.ok(back.body.includes('열었어요'))
})
