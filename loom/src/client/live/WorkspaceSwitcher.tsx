import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../components/Icon';

type WorkspaceOption = { spaceId: string; name: string };

export function WorkspaceSwitcher({ groups, selected, disabled, onSelect, badge = false }: {
  groups: readonly WorkspaceOption[]; selected: string | null; disabled: boolean; onSelect(spaceId: string): void; badge?: boolean;
}) {
  const listId = useId();
  const valueId = listId + '-value';
  const container = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeSpace, setActiveSpace] = useState<string>();
  const current = groups.find(group => group.spaceId === selected);
  const active = groups.find(group => group.spaceId === activeSpace) ?? current ?? groups[0];
  const expanded = open && !disabled;
  const optionId = (spaceId: string) => listId + '-' + spaceId;
  const activeId = expanded && active ? optionId(active.spaceId) : undefined;

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [expanded]);
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  function expand(last = false) {
    setActiveSpace(current?.spaceId ?? (last ? groups.at(-1) : groups[0])?.spaceId);
    setOpen(true);
  }
  function select(spaceId: string) {
    setOpen(false);
    if (spaceId !== selected) onSelect(spaceId);
  }
  function keyboard(event: KeyboardEvent<HTMLButtonElement>) {
    if (!expanded) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        expand(event.key === 'ArrowUp');
      }
      return;
    }
    const index = active ? groups.indexOf(active) : 0;
    switch (event.key) {
      case 'ArrowDown': setActiveSpace(groups[Math.min(index + 1, groups.length - 1)]?.spaceId); break;
      case 'ArrowUp': setActiveSpace(groups[Math.max(0, index - 1)]?.spaceId); break;
      case 'Home': setActiveSpace(groups[0]?.spaceId); break;
      case 'End': setActiveSpace(groups.at(-1)?.spaceId); break;
      case 'Enter':
      case ' ': if (active) select(active.spaceId); break;
      case 'Escape': setOpen(false); event.stopPropagation(); break;
      default: return;
    }
    event.preventDefault();
  }

  return <div className="lv-workspace-picker" ref={container}>
    <button type="button" className="lv-workspace-trigger" role="combobox" aria-label="切换群工作空间"
      aria-expanded={expanded} aria-controls={listId} aria-activedescendant={activeId} aria-describedby={valueId}
      disabled={disabled} onClick={() => expanded ? setOpen(false) : expand()} onKeyDown={keyboard} onBlur={() => setOpen(false)}>
      {badge && <span className="lv-rail-initial" aria-hidden="true">{Array.from(current?.name ?? '群')[0]}</span>}
      <span id={valueId} className="lv-workspace-name" title={current?.name}>{current?.name ?? '选择工作群'}</span><Icon name="down" size={14} />
    </button>
    <ul id={listId} className="lv-workspace-options" role="listbox" aria-label="工作空间" hidden={!expanded}>
      {groups.map(group => <li key={group.spaceId} id={optionId(group.spaceId)} role="option" aria-selected={group.spaceId === selected}
        className={group === active ? 'is-active' : undefined} onMouseDown={event => event.preventDefault()} onClick={() => select(group.spaceId)}>
        <span>{group.name}</span>
        {group.spaceId === selected && <Icon name="check" size={16} />}
      </li>)}
    </ul>
  </div>;
}
