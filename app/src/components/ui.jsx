import { useEffect, useState } from 'react';

export function Field({ label, children }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export function Text({ value, onCommit, placeholder }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  return <input value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)}
    onBlur={() => v !== (value ?? '') && onCommit(v)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />;
}

export function Check({ label, checked, onChange }) {
  return <label className="check"><input type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} /> {label}</label>;
}

export function Select({ value, options, onChange }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {options.map((o) => (Array.isArray(o) ? <option key={o[0]} value={o[0]}>{o[1]}</option> : <option key={o} value={o}>{o}</option>))}
    </select>
  );
}
