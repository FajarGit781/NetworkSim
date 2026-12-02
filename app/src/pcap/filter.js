// Small Wireshark-like display filter:
//   hsr            prp && icmp          !arp
//   ip.addr == 10.0.0.1                  prp.lan == B
//   hsr.seqnr > 100 || eth.src == aa:bb:cc:dd:ee:ff
//   (icmp or arp) and not vlan
// Fields come from decode().f; bare words test protocol presence.

function tokenize(s) {
  const re = /\s*(\(|\)|&&|\|\||==|!=|>=|<=|>|<|!|[A-Za-z0-9_.:\-/]+|"[^"]*")/y;
  const out = [];
  let m;
  re.lastIndex = 0;
  while (re.lastIndex < s.length) {
    if (/^\s*$/.test(s.slice(re.lastIndex))) break;
    m = re.exec(s);
    if (!m) throw new Error(`Unexpected "${s.slice(re.lastIndex).trim().slice(0, 10)}"`);
    out.push(m[1]);
  }
  return out;
}

export function compileFilter(src) {
  const text = src.trim();
  if (!text) return () => true;
  const t = tokenize(text);
  let i = 0;
  const peek = () => t[i];
  const next = () => t[i++];
  const isOr = (x) => x === '||' || x === 'or';
  const isAnd = (x) => x === '&&' || x === 'and';
  const isNot = (x) => x === '!' || x === 'not';

  function parseOr() {
    let l = parseAnd();
    while (isOr(peek())) { next(); const r = parseAnd(); const a = l; l = (p) => a(p) || r(p); }
    return l;
  }
  function parseAnd() {
    let l = parseNot();
    while (isAnd(peek())) { next(); const r = parseNot(); const a = l; l = (p) => a(p) && r(p); }
    return l;
  }
  function parseNot() {
    if (isNot(peek())) { next(); const e = parseNot(); return (p) => !e(p); }
    return parsePrimary();
  }
  function parsePrimary() {
    const tok = next();
    if (tok === undefined) throw new Error('Unexpected end of filter');
    if (tok === '(') {
      const e = parseOr();
      if (next() !== ')') throw new Error('Missing )');
      return e;
    }
    const field = tok.toLowerCase();
    const op = peek();
    if (['==', '!=', '>', '<', '>=', '<=', 'eq', 'ne'].includes(op)) {
      next();
      let val = next();
      if (val === undefined) throw new Error(`Missing value after ${op}`);
      val = val.replace(/^"|"$/g, '');
      const num = /^(0x[0-9a-f]+|\d+)$/i.test(val) ? Number(val) : null;
      const cmp = (x) => {
        if (x === undefined || x === null) return false;
        const xv = typeof x === 'number' ? x : String(x).toLowerCase();
        const vv = num !== null && typeof x === 'number' ? num : val.toLowerCase();
        switch (op) {
          case '==': case 'eq': return xv === vv;
          case '!=': case 'ne': return xv !== vv;
          case '>': return xv > vv;
          case '<': return xv < vv;
          case '>=': return xv >= vv;
          case '<=': return xv <= vv;
          default: return false;
        }
      };
      return (p) => {
        const x = p.f[field];
        if (Array.isArray(x)) return op === '!=' || op === 'ne' ? x.every(cmp) : x.some(cmp);
        return cmp(x);
      };
    }
    return (p) => p.protos.includes(field) || p.f[field] !== undefined;
  }

  const e = parseOr();
  if (i < t.length) throw new Error(`Unexpected "${t[i]}"`);
  return e;
}
