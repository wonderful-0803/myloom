import React, { useContext, useEffect, useRef, useState } from 'react';
import type { LoomTask } from '../../../../src/app/loom-types';
import { enc, openFeishuAuthorization } from './api';
import { WorkspaceContext, useRecordWorkspace, useWorkspaceRequest } from './context';

type Feedback = { kind: 'status' | 'alert'; text: string };

export function SharedContextGrant({ task }: { task: LoomTask }) {
  const { data } = useRecordWorkspace();
  const snapshot = useContext(WorkspaceContext)?.data;
  if (!task.sharedContextAvailable) return null;
  const scope = [snapshot?.identity?.tenantKey, snapshot?.identity?.uid, snapshot?.connection?.appId, data.workspace?.group?.chatId, task.id];
  return <TaskGrant key={JSON.stringify(scope)} ticketId={task.id} />;
}

function TaskGrant({ ticketId }: { ticketId: string }) {
  const { locked } = useRecordWorkspace();
  const request = useWorkspaceRequest();
  const path = `/tasks/${enc(ticketId)}/shared-context-grant`;
  const [action, setAction] = useState<'POST' | 'DELETE' | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  async function change(method: 'POST' | 'DELETE') {
    if (locked || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setAction(method);
    setFeedback(null);
    try {
      if (method === 'DELETE') {
        const result = await request<{ revoked: true }>(path, method, {}, controller.signal);
        if (controller.signal.aborted) return;
        if (result.revoked !== true) throw new Error();
        setFeedback({ kind: 'status', text: '已撤销读取授权。' });
      } else {
        const result = await request<{ location: string }>(path, method, {}, controller.signal);
        if (controller.signal.aborted) return;
        openFeishuAuthorization(result.location);
      }
    } catch {
      if (!controller.signal.aborted) setFeedback({
        kind: 'alert',
        text: method === 'POST' ? '暂时无法发起授权，请刷新后重试。' : '无法撤销读取授权，请重试。',
      });
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setAction(null);
    }
  }

  return <section className="lv-block">
    <h3>话题原文</h3>
    <div className="lv-inline">
      <button type="button" className="lv-btn is-primary" disabled={locked || !!action} onClick={() => void change('POST')}>{action === 'POST' ? '正在打开飞书…' : '在本机打开话题'}</button>
      <button type="button" className="lv-btn" disabled={locked || !!action} onClick={() => void change('DELETE')}>{action === 'DELETE' ? '正在撤销…' : '撤销读取授权'}</button>
    </div>
    <div className="lv-fine" role="status">{feedback?.kind === 'status' && feedback.text}</div>
    {feedback?.kind === 'alert' && <p className="lv-error" role="alert">{feedback.text}</p>}
  </section>;
}
