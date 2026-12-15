/** Keep one request in flight and pause automatic reads while the page is hidden. */
export function startLiveSync<T>(options: {
  load: (signal: AbortSignal) => Promise<T>;
  value: (value: T) => void;
  error: (error: unknown) => void;
  interval?: number;
  timeout?: number;
}) {
  let stopped = false, visible = !document.hidden, resumed = false;
  let interval: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined, controller: AbortController | undefined;
  let automatic = false;
  const hidden = Symbol('page hidden');

  const refresh = (afterPending = false, background = false): Promise<void> => {
    if (stopped || (background && document.hidden)) return Promise.resolve();
    if (pending) return afterPending ? pending.then(() => refresh(false, background)) : pending;
    const active = controller = new AbortController();
    automatic = background;
    const timeout = setTimeout(() => active.abort(), options.timeout ?? 10000);
    pending = Promise.resolve().then(() => {
      active.signal.throwIfAborted();
      return options.load(active.signal);
    }).then(value => {
      if (!stopped && !active.signal.aborted) options.value(value);
    }, error => {
      if (!stopped && active.signal.reason !== hidden) options.error(error);
    }).finally(() => { clearTimeout(timeout); pending = undefined; });
    return pending;
  };
  const changed = () => { void refresh(false, true); };
  const schedule = () => {
    interval = setInterval(() => { resumed = false; changed(); }, options.interval ?? 3000);
  };
  const visibility = () => {
    if (visible === !document.hidden) return;
    visible = !document.hidden;
    if (!visible) {
      clearInterval(interval);
      if (automatic) controller?.abort(hidden);
      return;
    }
    resumed = true;
    schedule();
    void refresh(true, true);
  };
  const focus = () => {
    if (!visible) visibility();
    else if (resumed) resumed = false; // Visibility and focus can describe the same return.
    else changed();
  };
  window.addEventListener('focus', focus);
  window.addEventListener('hashchange', changed);
  document.addEventListener('visibilitychange', visibility);
  if (visible) { schedule(); changed(); }
  return {
    refresh: (afterPending = false) => refresh(afterPending),
    stop: () => {
      stopped = true;
      clearInterval(interval);
      controller?.abort();
      window.removeEventListener('focus', focus);
      window.removeEventListener('hashchange', changed);
      document.removeEventListener('visibilitychange', visibility);
    },
  };
}
