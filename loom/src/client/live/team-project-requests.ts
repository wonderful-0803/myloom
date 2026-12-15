import { useCallback, useEffect, useRef, useState } from 'react';
import { message, scopedApi, type Request } from './api';
import { requestId } from './request-id';

export const projectRequest = scopedApi({ installation: 'shared' });

export const teamProjectsEnabled = () => document.querySelector('meta[name="loom-team-projects"][content="1"]') !== null;

type ReadState<T> = { value?: T; error?: string; loading?: boolean };

export function useProjectRead<T>(path: string, shouldPoll?: (value: T) => boolean, request: Request = projectRequest) {
  const [state, setState] = useState<ReadState<T>>({ loading: true });
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setState(current => ({ value: current.value, loading: true }));
    setRevision(current => current + 1);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => void request<T>(path, 'GET', undefined, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setState({ value });
      if (shouldPoll?.(value)) timer = setTimeout(read, 3000);
    }, error => {
      if (!controller.signal.aborted) setState({ error: message(error) });
    });
    read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, revision, shouldPoll, request]);
  return { ...state, refresh };
}

export function useProjectWrite(request: Request = projectRequest) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const writing = useRef(false);
  const pending = useRef<{ input: string; key: string }>();
  const post = async <T,>(path: string, body: unknown): Promise<T> => {
    const input = JSON.stringify([path, body]);
    const key = pending.current?.input === input ? pending.current.key : requestId();
    pending.current = { input, key };
    const result = await request<T>(path, 'POST', body, undefined, { idempotencyKey: key });
    pending.current = undefined;
    return result;
  };
  const run = async (change: () => Promise<void>) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try { await change(); } catch (cause) { setError(message(cause)); }
    finally { writing.current = false; setBusy(false); }
  };
  return { run, post, busy, error };
}
