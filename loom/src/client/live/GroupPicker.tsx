import { useEffect, useId, useState } from 'react';
import { api, message } from './api';

type Candidates = { chats: { chatId: string; name: string }[]; incomplete?: boolean };

export function GroupPicker({ value, onChange, disabled = false, candidates }: {
  value: string; onChange: (value: string) => void; disabled?: boolean; candidates?: Candidates;
}) {
  const [list, setList] = useState<Candidates>(), [error, setError] = useState('');
  const [revision, refresh] = useState(0), [loading, setLoading] = useState(true), [manual, setManual] = useState(false);
  const id = useId();
  useEffect(() => {
    if (candidates) { setList(candidates); setLoading(false); return; }
    const abort = new AbortController();
    setLoading(true); setError('');
    void api<Candidates>('/workspaces/chats','GET',undefined,abort.signal).then(result => {
      if (!abort.signal.aborted) setList(result);
    }).catch(cause => { if (!abort.signal.aborted) { setList(undefined); setError(message(cause)); } })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [revision,candidates]);
  const names = new Map<string,number>();
  for (const group of list?.chats ?? []) names.set(group.name,(names.get(group.name) ?? 0)+1);
  return <div className="lv-picker">
    <label htmlFor={id}>工作群</label>
    {manual ? <input id={id} className="lv-input" disabled={disabled} value={value} placeholder="输入完整群名或群 ID" onChange={e=>onChange(e.target.value)} />
      : <select id={id} className="lv-input" disabled={disabled || loading || !list?.chats.length} value={value} onChange={e=>onChange(e.target.value)}>
          <option value="">{loading ? '正在查找共同加入的群…' : list?.chats.length ? '请选择要接入的群' : '暂无可选群'}</option>
          {list?.chats.map(group=><option key={group.chatId} value={group.chatId}>{group.name}{names.get(group.name)! > 1 ? ' · '+group.chatId : ''}</option>)}
        </select>}
    {!manual && !loading && (!list?.chats.length || list.incomplete) && <p role="status" className="lv-fine">{error || (list?.incomplete ? '部分群的成员身份暂未核验，请刷新重试。' : '暂未发现可接入的新群。将机器人加入你所在的工作群后刷新。')}</p>}
    <div className="lv-actions">
      {!manual && <button type="button" className="lv-link" disabled={disabled || loading} onClick={()=>{ onChange(''); refresh(n=>n+1); }}>刷新群列表</button>}
      {!candidates && <button type="button" className="lv-link" disabled={disabled} onClick={()=>{ onChange(''); setManual(!manual); }}>{manual ? '返回群列表' : '手动输入'}</button>}
    </div>
  </div>;
}
