import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { z } from 'zod'

export const teamProjectUnavailable = '团队项目暂不可用，请在 Loom 工作台检查项目连接后重试。'
export const teamProjectSecret = z.string().regex(/^[a-f0-9]{64}$/)
const maxResponseBytes = 2 * 1024 * 1024

export function projectOrigin(value: string) {
  const origin = URL.parse(value)
  if (origin?.protocol === 'https:' && (value === origin.origin || value === `${origin.origin}/`)) return origin
}

/** An HTTP rejection with a status but without confidential response content. */
export class ProjectResponseError extends Error {
  constructor(readonly status: number) { super(teamProjectUnavailable) }
}

/** Requests a fixed API path at the trusted origin over TLS and never follows redirects. */
export async function requestTeamProject(origin: URL, path: string, token: string, signal: AbortSignal, input?: unknown, ca?: string): Promise<unknown> {
  const endpoint = new URL(path, origin)
  if (endpoint.protocol !== 'https:' || endpoint.origin !== origin.origin) throw new Error(teamProjectUnavailable)
  const headers: Record<string, string | number> = { authorization: `Bearer ${token}`, accept: 'application/json' }
  const body = input === undefined ? undefined : JSON.stringify(input)
  if (body !== undefined) {
    headers.origin = origin.origin
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(body)
  }
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request(endpoint, { method: body === undefined ? 'GET' : 'POST', headers, agent: false,
      rejectUnauthorized: true, ca, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }, resolve)
    outgoing.once('error', reject)
    outgoing.end(body)
  })
  try {
    const status = response.statusCode ?? 0
    if (status < 200 || status >= 300) throw new ProjectResponseError(status)
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response as AsyncIterable<Buffer>) {
      length += chunk.byteLength
      if (length > maxResponseBytes) throw new Error(teamProjectUnavailable)
      chunks.push(chunk)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)))
  } finally {
    response.destroy()
  }
}
