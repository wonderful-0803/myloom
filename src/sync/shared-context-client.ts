import { createPrivateKey, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

const maxPrivateFileBytes = 4 * 1024
const maxResponseBytes = 128 * 1024
const maxTextBytes = 16 * 1024
export const unavailable = '话题上下文暂不可用，请在工作台检查授权后重试。'
export const codeSchema = z.string().length(43).regex(/^[A-Za-z0-9_-]+$/)
const configSchema = z.strictObject({ origin: z.string(), privateKeyFile: z.string() })
const responseSchema = z.strictObject({
  fragments: z.array(z.strictObject({
    id: z.string(),
    at: z.string(),
    text: z.string(),
    url: z.url({ protocol: /^https$/ }),
  })).max(20),
  truncated: z.boolean(),
})

export async function readPrivateFile(path: string, maxBytes = maxPrivateFileBytes): Promise<Buffer> {
  if (!isAbsolute(path) || !constants.O_NOFOLLOW || !process.geteuid) throw new Error(unavailable)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const [info, canonical, named] = await Promise.all([file.stat(), realpath(path), lstat(path)])
    if (canonical !== path || !named.isFile() || named.dev !== info.dev || named.ino !== info.ino ||
        !info.isFile() || info.uid !== process.geteuid() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
        info.size > maxBytes) throw new Error(unavailable)

    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > maxBytes) throw new Error(unavailable)
    return buffer.subarray(0, length)
  } finally {
    await file.close()
  }
}

export async function loadBridge(path: string) {
  const config = configSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readPrivateFile(path))))
  const url = new URL(config.origin)
  if (url.protocol !== 'https:' || url.origin !== config.origin) throw new Error(unavailable)

  const keyBytes = await readPrivateFile(config.privateKeyFile)
  try {
    const key = createPrivateKey(keyBytes)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(unavailable)
    return { endpoint: new URL('/orchestrator/api/loom/shared-context/read', url), key }
  } finally {
    keyBytes.fill(0)
  }
}

export async function readContext({ endpoint, key }: Awaited<ReturnType<typeof loadBridge>>, code: string, signal: AbortSignal) {
  const signed = JSON.stringify(['loom-shared-context-read-v1', endpoint.origin, code])
  const proof = sign(null, Buffer.from(signed), key).toString('base64url')
  const body = JSON.stringify({ code, proof })
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = httpsRequest(endpoint, {
      method: 'POST',
      agent: false,
      rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { origin: endpoint.origin, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, resolve)
    request.once('error', reject)
    request.end(body)
  })
  try {
    if (response.statusCode !== 200) throw new Error(unavailable)
    const chunks: Buffer[] = []
    let length = 0
    for await (const chunk of response as AsyncIterable<Buffer>) {
      length += chunk.byteLength
      if (length > maxResponseBytes) throw new Error(unavailable)
      chunks.push(chunk)
    }
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))
    const result = responseSchema.parse(JSON.parse(json))
    if (result.fragments.reduce((size, fragment) => size + Buffer.byteLength(fragment.text), 0) > maxTextBytes)
      throw new Error(unavailable)
    return result
  } finally {
    response.destroy()
  }
}
