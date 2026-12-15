import React, { useEffect, useId, useRef, useState } from 'react';
import { frequencyHints, frequencyNames, workFrequencies, type WorkFrequency } from '../../../../src/work-frequency';

export function WorkFrequencyField({ value, disabled, onChange }: {
  value: WorkFrequency; disabled: boolean; onChange(value: WorkFrequency): void;
}) {
  const id = useId(), help = useRef<HTMLDivElement>(null), pinned = useRef(false);
  const [open, setOpen] = useState(false);
  const levelIndex = workFrequencies.indexOf(value), lastLevel = workFrequencies.length - 1;
  const close = () => { pinned.current = false; setOpen(false); };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!help.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  return <div className="lv-frequency">
    <div className="lv-frequency-heading" ref={help} onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => { if (!pinned.current) setOpen(false); }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) close(); }}>
      <label htmlFor={id}>工作频率</label>
      <button type="button" className="lv-frequency-help" aria-label="查看四档工作频率说明"
        aria-expanded={open} aria-describedby={open ? id + '-help' : undefined}
        onFocus={() => setOpen(true)} onClick={() => { if (pinned.current) close(); else { pinned.current = true; setOpen(true); } }}>
        <span aria-hidden="true">i</span>
      </button>
      {open && <div role="tooltip" id={id + '-help'} className="lv-frequency-tooltip">
        <dl>{workFrequencies.map(level => <React.Fragment key={level}><dt>{frequencyNames[level]}</dt><dd>{frequencyHints[level]}</dd></React.Fragment>)}</dl>
      </div>}
    </div>
    <div className="lv-frequency-rail" style={{ '--lv-frequency-progress': `${levelIndex / lastLevel * 100}%` } as React.CSSProperties}>
      <input id={id} type="range" min={0} max={lastLevel} step={1} value={levelIndex} disabled={disabled}
        aria-valuetext={frequencyNames[value]} aria-describedby={id + '-hint'} onChange={e => onChange(workFrequencies[e.target.valueAsNumber]!)} />
      <div className="lv-frequency-stops">{workFrequencies.map(level =>
        <button type="button" key={level} disabled={disabled} aria-pressed={level === value} title={frequencyHints[level]}
          onClick={() => onChange(level)}>{frequencyNames[level]}</button>)}</div>
    </div>
    <p id={id + '-hint'} className="lv-fine">{frequencyHints[value]}</p>
  </div>;
}
