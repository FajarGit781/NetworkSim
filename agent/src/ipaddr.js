// IPv4 address/mask helpers: accept any prefix length (/0–/32) and dotted masks.
//   "10.0.0.1/25", "10.0.0.1/255.255.255.128", "10.0.0.1 255.255.255.128", "10.0.0.1"
const OCTETS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export const isIpv4 = (s) => { const m = OCTETS.exec(s); return !!m && m.slice(1).every((o) => Number(o) <= 255); };
const toInt = (s) => s.split('.').reduce((n, o) => (n * 256) + Number(o), 0);

export function maskToLen(mask) {
  if (/^\d{1,2}$/.test(mask)) {
    const l = Number(mask);
    if (l > 32) throw new Error(`invalid prefix length /${mask}`);
    return l;
  }
  if (!isIpv4(mask)) throw new Error(`invalid netmask ${mask}`);
  const bits = toInt(mask).toString(2).padStart(32, '0');
  if (/01/.test(bits)) throw new Error(`netmask ${mask} is not contiguous`);
  return bits.indexOf('0') === -1 ? 32 : bits.indexOf('0');
}

export const lenToMask = (l) => [0, 1, 2, 3].map((i) => ((l === 0 ? 0 : (0xffffffff << (32 - l)) >>> 0) >>> (24 - i * 8)) & 255).join('.');

/** One address in any accepted form -> "a.b.c.d/len". Without a mask the classful default is used. */
export function toCidr(entry) {
  const s = String(entry).trim();
  const m = /^([\d.]+)(?:\s*\/\s*|\s+)([\d.]+)$/.exec(s);
  const addr = m ? m[1] : s;
  if (!isIpv4(addr)) throw new Error(`invalid IPv4 address "${s}"`);
  if (m) return `${addr}/${maskToLen(m[2])}`;
  const first = Number(addr.split('.')[0]);
  return `${addr}/${first < 128 ? 8 : first < 192 ? 16 : 24}`;
}

/** A config IP field (comma-separated list) -> ["a.b.c.d/len", …]. */
export const cidrList = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean).map(toCidr);
