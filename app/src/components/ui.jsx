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

// ---------------------------------------------------------------- IPv4 + mask
const OCT = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIp = (s) => { const m = OCT.exec(s || ''); return !!m && m.slice(1).every((o) => Number(o) <= 255); };
const ipInt = (s) => s.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const intIp = (n) => [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join('.');
export const lenToMask = (l) => intIp(l === 0 ? 0 : 2 ** 32 - 2 ** (32 - l));
export function maskToLen(m) {
  if (/^\d{1,2}$/.test(m)) return Number(m) <= 32 ? Number(m) : null;
  if (!isIp(m)) return null;
  const bits = ipInt(m).toString(2).padStart(32, '0');
  return /01/.test(bits) ? null : (bits.indexOf('0') === -1 ? 32 : bits.indexOf('0'));
}
const hosts = (l) => (l >= 31 ? (l === 31 ? 2 : 1) : 2 ** (32 - l) - 2);
export const MASKS = Array.from({ length: 33 }, (_, i) => 32 - i).map((l) => [String(l), `/${l}  ${lenToMask(l)}  (${hosts(l).toLocaleString()} host${hosts(l) > 1 ? 's' : ''})`]);

/** Parse "ip/len", "ip/dotted", "ip dotted" -> { ip, len } (len null if missing/invalid). */
export function parseCidr(v) {
  const m = /^\s*([\d.]+)\s*(?:(?:\/|\s)\s*([\d.]+))?\s*$/.exec(String(v || ''));
  if (!m) return { ip: String(v || '').trim(), len: null };
  return { ip: m[1], len: m[2] === undefined ? null : maskToLen(m[2]) };
}

export function subnetInfo(ip, len) {
  if (!isIp(ip) || len === null) return null;
  const size = 2 ** (32 - len);
  const net = Math.floor(ipInt(ip) / size) * size;
  const bc = net + size - 1;
  return {
    network: `${intIp(net)}/${len}`, mask: lenToMask(len), broadcast: len >= 31 ? '—' : intIp(bc),
    range: len >= 31 ? `${intIp(net)} – ${intIp(bc)}` : `${intIp(net + 1)} – ${intIp(bc - 1)}`, hosts: hosts(len),
    isNetOrBc: len < 31 && (ipInt(ip) === net || ipInt(ip) === bc),
  };
}

/** IP address + subnet mask picker (any prefix /0–/32). Stores "a.b.c.d/len". */
export function IpField({ label, value, onCommit, defaultLen = 24, showInfo = true }) {
  const cur = parseCidr(value);
  const [ip, setIp] = useState(cur.ip);
  const [len, setLen] = useState(cur.len ?? defaultLen);
  useEffect(() => { const p = parseCidr(value); setIp(p.ip); setLen(p.len ?? defaultLen); }, [value, defaultLen]);
  const commit = (nip, nlen) => {
    const p = parseCidr(nip);            // also accept "10.0.0.1/26" or "10.0.0.1 255.255.255.192" typed in the IP box
    const l = p.len ?? nlen;
    const out = p.ip ? `${p.ip}/${l}` : '';
    setIp(p.ip); setLen(l);
    if (out !== (value || '')) onCommit(out);
  };
  const info = showInfo ? subnetInfo(ip, len) : null;
  const bad = ip && !isIp(ip);
  return (
    <div className="field">
      <span>{label}</span>
      <div className="ipmask">
        <input className={bad ? 'invalid' : ''} value={ip} placeholder="10.0.0.1" onChange={(e) => setIp(e.target.value)}
          onBlur={() => commit(ip, len)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        <select value={String(len)} onChange={(e) => commit(ip, Number(e.target.value))} title="Subnet mask">
          {MASKS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
        </select>
      </div>
      {bad && <span className="bad">invalid IPv4 address</span>}
      {info && (
        <span className="subnet-info">
          net {info.network} · mask {info.mask} · bcast {info.broadcast} · {info.hosts.toLocaleString()} hosts ({info.range})
          {info.isNetOrBc && <b className="bad"> — this is the network/broadcast address!</b>}
        </span>
      )}
    </div>
  );
}
