import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A server on 127.0.0.1 for one test. `handle` answers a path and returns true, or returns
 * nothing to leave the default: an empty-rule robots.txt, and 404 for the rest.
 */
export async function serve(
  handle: (path: string, res: ServerResponse, req: IncomingMessage) => true | undefined,
) {
  const seen: { path: string; cookie: string; at: number }[] = []
  const server = createServer((req, res) => {
    const path = req.url ?? '/'
    seen.push({ path, cookie: req.headers.cookie ?? '', at: Date.now() })
    res.on('error', () => {})
    if (handle(path, res, req)) return
    const robots = path === '/robots.txt'
    res.writeHead(robots ? 200 : 404, { 'content-type': 'text/plain' })
    res.end(robots ? 'User-agent: *\nAllow: /\n' : 'none')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    seen,
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    hits: (path: string) => seen.filter((request) => request.path === path).length,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Answers with a small page whose main content is `body`. */
export function html(res: ServerResponse, body: string): true {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>Page</title><main><h1>Page</h1>${body}</main>`)
  return true
}
