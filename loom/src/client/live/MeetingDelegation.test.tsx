// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Delegations } from './Delegations'
import type { LoomDelegation, LoomSnapshot } from '../../../../src/app/loom-types'
import { WorkspaceContext, type Workspace } from './context'
import { api } from './api'
vi.mock('./api', async original=>({...await original<typeof import('./api')>(),api:vi.fn()}))
let host:HTMLDivElement,root:Root
beforeEach(()=>{(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;host=document.createElement('div');document.body.append(host);root=createRoot(host);vi.mocked(api).mockReset()})
afterEach(async()=>{await act(async()=>root.unmount());host.remove()})
const button=(text:string)=>[...document.querySelectorAll('button')].find(b=>b.textContent===text)!
async function render({ items = [], delegations = [], create = false }: {
  items?: NonNullable<LoomSnapshot['recordings']>['items']; delegations?: LoomDelegation[]; create?: boolean
} = {}){
 const go = vi.fn()
 const value={data:{workspace:{mode:'group'},policyRevision:4,mode:'auto',paused:false,automation:{maxWorkers:2},rules:[],delegations,recordings:{available:true,provider:'bailian',items},
  connection:{chats:[{chatId:'oc_team',name:'工作群',listen:'all'}]}},locked:false,refresh:vi.fn(),notify:vi.fn(),run:vi.fn(),go} as unknown as Workspace
 await act(async()=>root.render(<WorkspaceContext.Provider value={value}><Delegations create={create} /></WorkspaceContext.Provider>))
 return go
}
it('creates standard delegations through the dialog without a recording delegation option',async()=>{
 await render({create:true})
 expect(button('录音会议纪要')).toBeUndefined()
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('飞书群消息')
 expect(document.querySelector<HTMLDetailsElement>('[role="dialog"] .lv-delegation-optional')?.open).toBe(false)
 expect(document.querySelector('.is-consent')).toBeNull()
 expect(api).not.toHaveBeenCalled()
})

it('lists published delegations and their task links without showing the workspace settings or recording activity', async () => {
 const at = '2026-11-24T03:00:00.000Z'
 const go = await render({
   items: [
     { id: 'active', title: '进行中的录音.m4a', status: 'transcribing', at, updatedAt: at, transcriptReady: false },
     { id: 'history', title: '历史录音.m4a', status: 'revoked', at, updatedAt: at, transcriptReady: false },
   ],
   delegations: [{ id: 'weekly', title: '整理团队记录', description: '', enabled: true, available: true,
     mode: 'auto', chatIds: ['oc_team'], keywords: [], createdAt: at, updatedAt: at,
     scopes: [{ chatId: 'oc_team', name: '工作群' }], taskIds: ['task-1'] }],
 })
 expect(host.textContent).toContain('已发布的委托')
 expect(host.textContent).toContain('整理团队记录')
 expect(host.textContent).not.toMatch(/自主处理|群录音纪要|进行中的录音|历史录音/)
 const entry = host.querySelector<HTMLDetailsElement>('.lv-delegation-entry')!
 expect(entry.open).toBe(false)
 const remove = host.querySelector<HTMLButtonElement>('.lv-delegation-controls [aria-label="删除整理团队记录"]')!
 expect(remove.previousElementSibling?.textContent).toBe('编辑')
 await act(async () => remove.click())
 expect(document.querySelector('[role="dialog"]')?.textContent).toContain('整理团队记录')
 await act(async () => button('取消').click())
 expect(document.querySelector('[role="dialog"]')).toBeNull()
 expect(api).not.toHaveBeenCalled()
 await act(async () => entry.querySelector('summary')!.click())
 await act(async () => button('任务 1').click())
 expect(go).toHaveBeenCalledWith('tasks', { delegation: 'weekly' })
 expect(api).not.toHaveBeenCalled()
 vi.mocked(api).mockResolvedValueOnce({ message: '委托已删除。' })
 await act(async () => remove.click())
 await act(async () => button('确认删除').click())
 expect(api).toHaveBeenCalledTimes(1)
 expect(api).toHaveBeenCalledWith('/delegations/weekly', 'DELETE', { revision: 4 })
 expect(document.querySelector('[role="dialog"]')).toBeNull()
})
