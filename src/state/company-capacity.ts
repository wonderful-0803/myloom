/** Shared process budgets across isolated group runtimes. Stops and delivery never wait for model slots. */
import { setTimeout as delay } from 'node:timers/promises'
import type { CompanyBackend } from './server.ts'
/** A bounded company pilot shares worker/model capacity while preserving each group's persisted queues. */
export class CompanyCapacity {
  private workers = 0
  private assessors = 0
  private dream?: AbortController
  constructor(private maxWorkers = 2, private maxAssessors = 1) {
    if (![maxWorkers, maxAssessors].every(value => Number.isInteger(value) && value >= 1 && value <= 20)) throw Error('Invalid shared company capacity')
  }
  /** A single idle computation yields as soon as foreground compute is admitted. */
  interruptDream() { this.dream?.abort() }
  async whenIdle<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.workers || this.assessors || this.dream) return
    const controller = new AbortController()
    this.dream = controller
    try { return await run(controller.signal) } finally { this.dream = undefined }
  }
  async useWorker<T>(run: () => Promise<T>): Promise<T | undefined> {
    if (this.workers >= this.maxWorkers) return
    this.interruptDream()
    this.workers++
    try { return await run() } finally { this.workers-- }
  }
  wrap(backend: CompanyBackend): CompanyBackend {
    return {
      supportsWorkerTeam: backend.supportsWorkerTeam,
      assess: async (candidate, job) => {
        this.interruptDream()
        while (this.assessors >= this.maxAssessors) { await delay(50, undefined, { signal: job.signal }); await job.assertCurrent() }
        this.assessors++
        try { await job.assertCurrent(); return await backend.assess(candidate, job) } finally { this.assessors-- }
      },
      work: async (request, job) => await this.useWorker(async () => {
        await job.assertCurrent()
        return backend.work(request, job)
      }) ?? { state: 'retry', delayMs: 1000 },
      ...(backend.groupSummary ? { groupSummary: input => this.useWorker(() => backend.groupSummary!(input)) } : {}),
      stop: (...args) => backend.stop(...args), close: () => backend.close(), recover: id => backend.recover?.(id) ?? Promise.resolve(),
    }
  }
}
