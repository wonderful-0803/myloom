import { useEffect, useRef, useState } from 'react';
import { currentLoomRelease, loomReleases, releaseCategories, type LoomRelease, type LoomReleaseStatus } from '../../../../src/app/loom-releases';
import { Icon } from '../components/Icon';
import { scopedApi } from './api';
import { Panel, Sheet } from './ui';

const portal = scopedApi({ installation: 'shared' });
const path = '/workbench/personal/release';
const pendingKey = (key: string) => 'loom-release-pending:' + key;

function ReleaseNotes({ release }: { release: LoomRelease }) {
  return <div className="lv-release-notes">
    {releaseCategories.map(([key,label]) => release[key]?.length ? <section key={key}>
      <h3>{label}</h3>
      <ul>{release[key].map(note => <li key={note}>{note}</li>)}</ul>
    </section> : null)}
  </div>;
}

export function ReleaseAbout() {
  return <Panel title="关于" className="lv-release-about">
    <dl className="lv-release-version"><dt>当前版本</dt><dd>{currentLoomRelease.version}</dd></dl>
    <h3>版本信息</h3>
    <div className="lv-release-history">
      {loomReleases.map(release => <details key={release.version} open={release===currentLoomRelease}>
        <summary><span>{release.version}</span><time dateTime={release.date}>{release.date}</time></summary>
        <ReleaseNotes release={release} />
      </details>)}
    </div>
  </Panel>;
}

async function remember(receiptKey: string) {
  try {
    const result = await portal<LoomReleaseStatus>(path,'POST',{receiptKey},AbortSignal.timeout(5000));
    if (result.seen && result.receiptKey===receiptKey) {
      try { localStorage.removeItem(pendingKey(receiptKey)); } catch { /* Account receipt is saved. */ }
    }
  } catch { /* Retry an unconfirmed receipt when reopening or reconnecting. */ }
}

export function ReleaseAnnouncement({ enabled }: { enabled: boolean }) {
  const [notice,setNotice] = useState<LoomReleaseStatus>();
  const closed = useRef<string>();
  useEffect(() => {
    if (!enabled) { setNotice(undefined); return; }
    const abort = new AbortController();
    const load = async () => {
      try {
        const next = await portal<LoomReleaseStatus>(path,'GET',undefined,abort.signal);
        if (abort.signal.aborted || next.version!==currentLoomRelease.version || !next.receiptKey) return;
        let pending = closed.current===next.receiptKey;
        try {
          pending ||= localStorage.getItem(pendingKey(next.receiptKey))==='1';
          if (next.seen) localStorage.removeItem(pendingKey(next.receiptKey));
        } catch { /* The account receipt can be used in WebViews without local storage. */ }
        setNotice(!next.seen && !pending ? next : undefined);
        if (!next.seen && pending) void remember(next.receiptKey);
      } catch { /* Release notes remain available under Settings. */ }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.newValue==='1') setNotice(next => next && event.key===pendingKey(next.receiptKey) ? undefined : next);
    };
    void load();
    window.addEventListener('online',load);
    window.addEventListener('storage',onStorage);
    return () => {
      abort.abort();
      window.removeEventListener('online',load);
      window.removeEventListener('storage',onStorage);
    };
  },[enabled]);
  if (!enabled || !notice) return null;
  const close = () => {
    closed.current = notice.receiptKey;
    setNotice(undefined);
    try { localStorage.setItem(pendingKey(notice.receiptKey),'1'); } catch { /* Still try the account receipt. */ }
    void remember(notice.receiptKey);
  };
  return <Sheet kind="dialog" className="lv-release-dialog" title="更新公告" eyebrow={notice.version} onClose={close}
    actions={<><a className="lv-btn lv-action-control" href="#about" onClick={close}>
      查看版本信息<Icon name="arrow" size={16} />
    </a>
      <button type="button" className="lv-btn lv-action-control is-primary" onClick={close}>知道了</button></>}>
    <ReleaseNotes release={currentLoomRelease} />
  </Sheet>;
}
