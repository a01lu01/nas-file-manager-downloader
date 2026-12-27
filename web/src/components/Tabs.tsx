import { type ReactNode, useId, useState } from 'react';

interface TabsProps<T extends string> {
  label: string;
  items: ReadonlyArray<{ id: T; label: string; count?: number; attention?: boolean }>;
  value: T;
  onChange: (id: T) => void;
  children: ReactNode;
}

// Explicit activation keeps keyboard navigation from issuing extra list requests.
export function Tabs<T extends string>({ label, items, value, onChange, children }: TabsProps<T>) {
  const prefix = useId();
  const [focused, setFocused] = useState<T | null>(null);
  return (
    <>
      <div
        className="tasks-tabs"
        role="tablist"
        aria-label={label}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null);
        }}
      >
        {items.map(({ id, label: text, count, attention }, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`${prefix}-tab-${id}`}
            aria-selected={value === id}
            aria-controls={`${prefix}-panel-${id}`}
            tabIndex={(focused ?? value) === id ? 0 : -1}
            onFocus={() => setFocused(id)}
            className={value === id ? 'tasks-tab active' : 'tasks-tab'}
            onClick={() => onChange(id)}
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey) return;
              const n = items.length;
              let next: number;
              switch (event.key) {
                case 'ArrowRight':
                  next = (index + 1) % n;
                  break;
                case 'ArrowLeft':
                  next = (index + n - 1) % n;
                  break;
                case 'Home':
                  next = 0;
                  break;
                case 'End':
                  next = n - 1;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              const tab = event.currentTarget.parentElement?.children[next];
              if (tab instanceof HTMLElement) tab.focus();
            }}
          >
            <span>{text}</span>
            {count != null && (
              <span className={attention ? 'tasks-tab-pill is-attention' : 'tasks-tab-pill'}>
                {count}
              </span>
            )}
          </button>
        ))}
      </div>
      {items.map(({ id }) => (
        <div
          key={id}
          role="tabpanel"
          className="tasks-tab-panel"
          id={`${prefix}-panel-${id}`}
          aria-labelledby={`${prefix}-tab-${id}`}
          tabIndex={0}
          hidden={id !== value}
        >
          {id === value ? children : null}
        </div>
      ))}
    </>
  );
}
