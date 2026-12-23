type Item<K extends string> = { key: K; label: string; count?: number };

/** A group of toggle buttons on the `.seg` look, one pressed; each may carry a count. */
export function Segmented<K extends string>({ label, items, value, onChange }: { label: string; items: Item<K>[]; value: K; onChange(key: K): void }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {items.map((item) => {
        const on = item.key === value;
        return (
          <button key={item.key} type="button" className={on ? 'on' : undefined} aria-pressed={on} onClick={() => onChange(item.key)}>
            {item.label}
            {item.count !== undefined && <span className="n">{item.count.toLocaleString('en-US')}</span>}
          </button>
        );
      })}
    </div>
  );
}
