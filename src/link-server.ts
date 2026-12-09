// The notice's link. Orca's chat makes only web (http/https/mailto) and file links clickable, and
// no link form opens one particular chat, so the link points at this tiny server on this PC
// (127.0.0.1 only). A click asks it to show that chat in Orca's window. It answers only
// `GET /o/<token>/<chat id>` with the random token this install keeps in its own storage, and only
// when the request is addressed to 127.0.0.1 or localhost (so a web page cannot reach it through a
// rebound DNS name). It never reads a request body and never makes a request of its own.
import http from 'node:http'

const CHAT = /^[0-9a-fA-F-]{36}$/
const TOKEN = /^[0-9a-f]{24}$/

export type OpenChatById = (chatId: string) => Promise<void>

export function linkPath(token: string, chatId: string): string {
  return `/o/${token}/${chatId}`
}

/** Answers `GET /o/<token>/<chat id>`; anything else is 404. The token keeps other pages out. */
export function handleLinkRequest(
  token: string,
  open: OpenChatById
): (method: string | undefined, url: string | undefined) => Promise<{ status: number; body: string }> {
  return async (method, url) => {
    const match = /^\/o\/([^/]+)\/([^/?#]+)$/.exec(url ?? '')
    if (method !== 'GET' || !match || !TOKEN.test(match[1]) || match[1] !== token || !CHAT.test(match[2])) {
      return { status: 404, body: page('찾을 수 없어요.') }
    }
    try {
      await open(match[2].toLowerCase())
      return { status: 200, body: page('Orca에서 그 대화를 열었어요. 이 창은 닫아도 돼요.') }
    } catch {
      return { status: 200, body: page('그 대화를 열지 못했어요. 닫혔거나 지워졌을 수 있어요.') }
    }
  }
}

function page(text: string): string {
  return `<!doctype html><meta charset="utf-8"><title>작업 알림</title><body style="font:15px system-ui;padding:24px">${text}</body>`
}

/** Whether a request's Host header names this server on the loopback address, as the links do. */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (typeof host !== 'string') return false
  const h = host.trim().toLowerCase()
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`
}

export function startLinkServer(
  port: number,
  handle: ReturnType<typeof handleLinkRequest>,
  log: (m: string) => void
): { close(): void } | null {
  if (!Number.isInteger(port) || port <= 0) return null
  const server = http.createServer((req, res) => {
    const answer = isLoopbackHost(req.headers.host, port)
      ? handle(req.method, req.url)
      : Promise.resolve({ status: 421, body: page('찾을 수 없어요.') })
    void answer.then(({ status, body }) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
    })
  })
  server.on('error', (error) => log(`link server off: ${error.message}`))
  server.listen(port, '127.0.0.1')
  return { close: () => server.close() }
}
