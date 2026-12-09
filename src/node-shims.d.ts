// The few Node APIs the worker uses, so `tsc -p .` type-checks without @types/node.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: {
      timeout?: number
      windowsHide?: boolean
      maxBuffer?: number
      env?: Record<string, string | undefined>
    },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
}

declare module 'node:path' {
  const path: {
    join(...parts: string[]): string
    dirname(p: string): string
    isAbsolute(p: string): boolean
  }
  export default path
}

declare module 'node:crypto' {
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:http' {
  type IncomingMessage = { method?: string; url?: string; headers: Record<string, string | string[] | undefined> & { host?: string } }
  type ServerResponse = {
    writeHead(status: number, headers: Record<string, string>): void
    end(body: string): void
  }
  type Server = {
    on(event: 'error', listener: (error: Error) => void): Server
    on(event: 'listening', listener: () => void): Server
    listen(port: number, host: string): Server
    close(): void
  }
  const http: {
    createServer(listener: (req: IncomingMessage, res: ServerResponse) => void): Server
  }
  export default http
}

declare const process: {
  env: Record<string, string | undefined>
  platform: string
  execPath: string
}
