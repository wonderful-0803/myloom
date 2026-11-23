import { afterEach, expect, it, vi } from 'vitest'
import { FeishuMemberNames } from '../src/sources/feishu-members.ts'

afterEach(() => vi.useRealTimers())
it('coalesces concurrent group lookups and isolates late responses after a workspace switch', async () => {
  const names = new FeishuMemberNames()
  let finish!: (users: { member_id: string; name: string }[]) => void
  const old = vi.fn(() => new Promise<{ member_id: string; name: string }[]>(done => { finish = done }))
  const current = vi.fn(async () => [{ member_id: 'ou_a', name: '乙' }])
  names.lookup('scope-a','ou_a',old)
  names.lookup('scope-a','ou_b',old)
  names.lookup('scope-b','ou_a',current)
  await new Promise(resolve => setImmediate(resolve))
  finish([{member_id:'ou_a',name:'甲'}])
  await new Promise(resolve => setImmediate(resolve))
  expect(names.lookup('scope-b','ou_a',current)).toBe('乙')
  expect(old).toHaveBeenCalledTimes(1); expect(current).toHaveBeenCalledTimes(1)
})
it('recovers after a directory error with bounded retries and ignores ID placeholders', async () => {
  vi.useFakeTimers({toFake:['Date']})
  const names = new FeishuMemberNames()
  const read = vi.fn().mockRejectedValueOnce(Error('not available')).mockResolvedValue([{member_id:'ou_a',name:'  甲 '},{member_id:'ou_b',name:'ou_b'}])
  expect(names.lookup('scope','ou_a',read)).toBeUndefined()
  await new Promise(resolve => setImmediate(resolve))
  names.lookup('scope','ou_a',read); expect(read).toHaveBeenCalledTimes(1)
  vi.setSystemTime(Date.now()+31_000)
  names.lookup('scope','ou_a',read)
  await new Promise(resolve => setImmediate(resolve))
  expect(names.lookup('scope','ou_a',read)).toBe('甲')
  expect(names.lookup('scope','ou_b',read)).toBeUndefined()
})
