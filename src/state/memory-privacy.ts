/** A body-free erasure journal kept outside point-in-time database snapshots. */
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

const digest = /^[a-f0-9]{64}$/
const marker = /^(\d{13})-([a-f0-9]{64})$/
async function ownedDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid()) || await realpath(path) !== path)
    throw new Error('Memory privacy journal requires a private owned directory')
}

/** Prevents an older SQL recovery copy from reviving forgotten notes and queued source events. */
export class MemoryPrivacyJournal {
  private constructor(private directory: string) {}
  static async open(directory: string) {
    if (!isAbsolute(directory) || resolve(directory) !== directory) throw new Error('An absolute memory journal directory is required')
    await ownedDirectory(directory)
    return new MemoryPrivacyJournal(directory)
  }
  async forget(owner: string, id: string, at: number) {
    if (!digest.test(owner) || !digest.test(id) || !Number.isSafeInteger(at) || String(at).length !== 13) throw new Error('Invalid memory journal marker')
    const directory = join(this.directory, owner)
    await ownedDirectory(directory)
    const file = await open(join(directory, at + '-' + id), 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (file) { try { await file.sync() } finally { await file.close() } }
    for (const path of [directory, this.directory]) {
      const handle = await open(path, 'r')
      try { await handle.sync() } finally { await handle.close() }
    }
  }
  async lookup(owner: string) {
    if (!digest.test(owner)) throw new Error('Invalid memory journal owner')
    const directory = join(this.directory, owner)
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    let cutoff = 0
    const forgotten = new Set<string>()
    for (const name of names) {
      const match = name.match(marker)
      if (!match) throw new Error('Invalid memory journal entry')
      cutoff = Math.max(cutoff, Number(match[1]))
      forgotten.add(match[2]!)
    }
    return { cutoff, forgotten }
  }
}
