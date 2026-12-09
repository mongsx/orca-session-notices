// The notice's link. Orca's chat makes only web (http/https/mailto) and file links clickable, and
// no link form opens one particular chat, so the link points at this tiny server on this PC
// (127.0.0.1 only). A click asks it to show that chat in Orca's window. It answers only
// `GET /o/<token>/<chat id>` with the random token this install keeps in its own storage, and only
// when the request is addressed to 127.0.0.1 or localhost (so a web page cannot reach it through a
// rebound DNS name). It never reads a request body and never makes a request of its own.
import { timingSafeEqual } from 'node:crypto'
import http from 'node:http'

const CHAT = /^[0-9a-fA-F-]{36}$/
const TOKEN = /^[0-9a-f]{24}$/

export type OpenChatById = (chatId: string) => Promise<void>

export function linkPath(token: string, chatId: string): string {
  return `/o/${token}/${chatId}`
}

/** Compares two tokens in constant time (for equal lengths; a different length is simply false). */
export function sameToken(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** Answers `GET /o/<token>/<chat id>`; anything else is 404. The token keeps other pages out. */
export function handleLinkRequest(
  token: string,
  open: OpenChatById
): (method: string | undefined, url: string | undefined) => Promise<{ status: number; body: string }> {
  return async (method, url) => {
    const match = /^\/o\/([^/]+)\/([^/?#]+)$/.exec(url ?? '')
    if (method !== 'GET' || !match || !TOKEN.test(match[1]) || !sameToken(match[1], token) || !CHAT.test(match[2])) {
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

export type LinkServer = {
  /** True only once the port is really ours; links are put in notices only then. */
  isListening(): boolean
  close(): void
}

/**
 * Starts the link server, or answers null for port 0. If the port cannot be taken (another program
 * has it), the server stays off and `isListening()` stays false, so no notice links to that port.
 */
export function startLinkServer(
  port: number,
  handle: ReturnType<typeof handleLinkRequest>,
  log: (m: string) => void
): LinkServer | null {
  if (!Number.isInteger(port) || port <= 0) return null
  let listening = false
  const server = http.createServer((req, res) => {
    const answer = isLoopbackHost(req.headers.host, port)
      ? handle(req.method, req.url)
      : Promise.resolve({ status: 421, body: page('찾을 수 없어요.') })
    void answer.then(({ status, body }) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
    })
  })
  server.on('listening', () => {
    listening = true
  })
  server.on('error', (error) => {
    listening = false
    log(`link server off, notices go out without links: ${error.message}`)
    try {
      server.close()
    } catch {
      // Never started listening: nothing to close.
    }
  })
  server.listen(port, '127.0.0.1')
  return {
    isListening: () => listening,
    close: () => {
      listening = false
      try {
        server.close()
      } catch {
        // Already closed.
      }
    }
  }
}
