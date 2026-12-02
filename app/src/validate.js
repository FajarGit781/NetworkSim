// Static topology checks ("this is not allowed / this will not work"), evaluated while editing.
// Each problem: { sev: 'error'|'warning'|'info', code, msg, nodes: [ids], links: [ids] }
import { portsFor } from './ports.js';

const OCT = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIp = (s) => { const m = OCT.exec(s || ''); return !!m && m.slice(1).every((o) => Number(o) <= 255); };
const ipInt = (s) => s.split('.').reduce((n, o) => n * 256 + Number(o), 0);
function parseCidr(v) {
  const m = /^\s*([\d.]+)\s*(?:(?:\/|\s)\s*([\d.]+))?\s*$/.exec(String(v || ''));
  if (!m) return null;
  let len = 24;
  if (m[2] !== undefined) {
    if (/^\d{1,2}$/.test(m[2])) len = Number(m[2]);
    else if (isIp(m[2])) { const bits = ipInt(m[2]).toString(2).padStart(32, '0'); len = /01/.test(bits) ? -1 : (bits.indexOf('0') === -1 ? 32 : bits.indexOf('0')); } else len = -1;
  } else {
    const first = Number(m[1].split('.')[0]);
    len = first < 128 ? 8 : first < 192 ? 16 : 24;
  }
  return { ip: m[1], len };
}
const netOf = (ip, len) => { const size = 2 ** (32 - len); return Math.floor(ipInt(ip) / size) * size; };
const intIp = (n) => [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join('.');

export function validate(topo, catalog, features = null) {
  const out = [];
  const add = (sev, code, msg, nodes = [], links = []) => out.push({ sev, code, msg, nodes, links });
  if (!catalog) return out;
  const N = new Map(topo.nodes.filter((n) => catalog[n.type]).map((n) => [n.id, n]));
  const cat = (n) => catalog[n.type];
  const role = (n) => cat(n).role;
  const mode = (n) => n.config?.mode || cat(n).defaults?.mode || 'switch';
  const lab = (n, p) => portsFor(cat(n), n.config).find((x) => x.id === p)?.label ?? p;
  const nm = (n) => n.name || n.id;
  const isHsr = (n, p) => ['p1', 'p2'].includes(p) && (role(n) === 'danh' || (role(n) === 'switch' && mode(n) === 'hsr-redbox'));
  const isPrp = (n, p) => ['p1', 'p2'].includes(p) && (role(n) === 'danp' || (role(n) === 'switch' && mode(n) === 'prp-redbox'));
  const isBridge = (n, p) => role(n) === 'switch' && !isHsr(n, p) && !isPrp(n, p);
  const links = topo.links.filter((l) => N.has(l.a.node) && N.has(l.b.node));
  const linkAt = (id, p) => links.find((l) => (l.a.node === id && l.a.port === p) || (l.b.node === id && l.b.port === p));
  const peer = (l, id) => (l.a.node === id ? l.b : l.a);

  // ---------------------------------------------------------------- HSR / PRP wiring
  for (const l of links) {
    const A = N.get(l.a.node); const B = N.get(l.b.node);
    if (l.a.node === l.b.node) { add('error', 'self-link', `Cable ${l.id} connects ${nm(A)} to itself (${lab(A, l.a.port)} – ${lab(A, l.b.port)}): instant loop.`, [A.id], [l.id]); continue; }
    const ha = isHsr(A, l.a.port); const hb = isHsr(B, l.b.port);
    if (ha !== hb) {
      const [h, hp, o, op] = ha ? [A, l.a.port, B, l.b.port] : [B, l.b.port, A, l.a.port];
      add('error', 'hsr-peer', `HSR ring port ${lab(h, hp)} of ${nm(h)} is connected to ${nm(o)} [${lab(o, op)}], which is not an HSR node. An HSR ring may only contain DANH devices and HSR RedBox ring ports; connect other devices through an HSR RedBox interlink.`, [h.id, o.id], [l.id]);
    }
    if (isPrp(A, l.a.port) && isPrp(B, l.b.port)) {
      add('warning', 'prp-direct', `${nm(A)} [${lab(A, l.a.port)}] is cabled directly to ${nm(B)} [${lab(B, l.b.port)}]. This works only as a point-to-point LAN; normally each PRP port goes to a LAN A or LAN B switch.`, [A.id, B.id], [l.id]);
    }
  }

  // L2 segments: all bridge ports of one switch form one broadcast domain (VLANs ignored)
  const parent = new Map();
  const key = (n, p) => (isBridge(n, p) ? `sw:${n.id}` : `${n.id}:${p}`);
  const find = (k) => { while (parent.has(k) && parent.get(k) !== k) k = parent.get(k); return k; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const l of links) union(key(N.get(l.a.node), l.a.port), key(N.get(l.b.node), l.b.port));

  const lanMembers = new Map();   // segment -> { A: [ids], B: [ids] }
  for (const n of N.values()) {
    if (!(role(n) === 'danp' || (role(n) === 'switch' && mode(n) === 'prp-redbox'))) continue;
    const la = linkAt(n.id, 'p1'); const lb = linkAt(n.id, 'p2');
    if (la && lb && find(key(n, 'p1')) === find(key(n, 'p2'))) {
      add('error', 'prp-same-lan', `${nm(n)}: PRP port A and port B end up in the same network. LAN A and LAN B must be two completely separate networks (no cable or switch between them), otherwise every frame arrives twice through the same LAN and redundancy is lost.`, [n.id], [la.id, lb.id]);
    }
    for (const [p, lan] of [['p1', 'A'], ['p2', 'B']]) {
      if (!linkAt(n.id, p)) continue;
      const seg = find(key(n, p));
      if (!lanMembers.has(seg)) lanMembers.set(seg, { A: [], B: [] });
      lanMembers.get(seg)[lan].push(n.id);
    }
    if (!!la !== !!lb) add('warning', 'prp-single', `${nm(n)}: only PRP ${la ? 'LAN A' : 'LAN B'} is connected — the device has no redundancy.`, [n.id]);
  }
  for (const m of lanMembers.values()) {
    if (m.A.length && m.B.length) {
      const a = m.A.filter((x) => !m.B.includes(x)); const b = m.B.filter((x) => !m.A.includes(x));
      if (a.length && b.length) {
        add('error', 'prp-crossed', `LAN A and LAN B are crossed: port A of ${a.map((x) => nm(N.get(x))).join(', ')} and port B of ${b.map((x) => nm(N.get(x))).join(', ')} are in the same LAN. Connect all A ports to one LAN and all B ports to the other.`, [...a, ...b]);
      }
    }
  }

  // HSR rings
  const hsrNodes = [...N.values()].filter((n) => role(n) === 'danh' || (role(n) === 'switch' && mode(n) === 'hsr-redbox'));
  const seenRing = new Set();
  for (const n of hsrNodes) {
    if (seenRing.has(n.id)) continue;
    const ring = []; const stack = [n.id];
    while (stack.length) {
      const id = stack.pop();
      if (seenRing.has(id)) continue;
      seenRing.add(id); ring.push(id);
      for (const p of ['p1', 'p2']) {
        const l = linkAt(id, p);
        if (!l) continue;
        const o = peer(l, id);
        if (isHsr(N.get(o.node), o.port)) stack.push(o.node);
      }
    }
    const open = ring.filter((id) => ['p1', 'p2'].some((p) => { const l = linkAt(id, p); return !l || !isHsr(N.get(peer(l, id).node), peer(l, id).port); }));
    if (open.length && ring.length > 1) add('warning', 'hsr-open', `HSR ring ${ring.map((x) => nm(N.get(x))).join(' – ')} is not closed (open at ${open.map((x) => nm(N.get(x))).join(', ')}). An open ring has no redundancy.`, ring);
    else if (ring.length === 1 && ['p1', 'p2'].every((p) => !linkAt(n.id, p))) { /* unconnected: reported below */ }
    if (ring.length > 50) add('warning', 'hsr-size', `HSR ring has ${ring.length} nodes; IEC 62439-3 recommends at most 50.`, ring);
  }

  // ---------------------------------------------------------------- L2 loops, MRP, STP
  const sw = [...N.values()].filter((n) => role(n) === 'switch');
  const swLinks = links.filter((l) => l.a.node !== l.b.node && isBridge(N.get(l.a.node), l.a.port) && isBridge(N.get(l.b.node), l.b.port));
  const comp = new Map(sw.map((n) => [n.id, n.id]));
  const cf = (x) => { while (comp.get(x) !== x) x = comp.get(x); return x; };
  const loopEdges = [];
  for (const l of swLinks) {
    const a = cf(l.a.node); const b = cf(l.b.node);
    if (a === b) loopEdges.push(l); else comp.set(a, b);
  }
  const reported = new Set();
  for (const l of loopEdges) {
    const root = cf(l.a.node);
    if (reported.has(root)) continue;
    reported.add(root);
    const members = sw.filter((n) => cf(n.id) === root);
    const inLoop = swLinks.filter((x) => cf(x.a.node) === root);
    const unprotected = members.filter((n) => !n.config?.stp?.enabled && !n.config?.mrp?.enabled);
    if (unprotected.length) {
      add('error', 'l2-loop', `Layer-2 loop between ${members.map(nm).join(', ')} without loop protection on ${unprotected.map(nm).join(', ')}. This causes a broadcast storm. Enable RSTP on all of them, configure the ring as MRP (one MRM + MRCs), or remove a redundant cable.`, members.map((n) => n.id), inLoop.map((x) => x.id));
    }
  }

  const mrpSw = sw.filter((n) => n.config?.mrp?.enabled);
  const mrpSeen = new Set();
  for (const n of mrpSw) {
    const m = n.config.mrp;
    if (isHsr(n, m.port1) || isPrp(n, m.port1) || isHsr(n, m.port2) || isPrp(n, m.port2)) {
      add('error', 'mrp-lre', `${nm(n)}: MRP ring ports ${lab(n, m.port1)}/${lab(n, m.port2)} are PRP/HSR ports in RedBox mode. MRP and PRP/HSR cannot share ports.`, [n.id]);
    }
    if (m.port1 === m.port2) add('error', 'mrp-ports', `${nm(n)}: MRP ring port 1 and port 2 are the same port.`, [n.id]);
    for (const p of [m.port1, m.port2]) {
      const l = linkAt(n.id, p);
      if (!l) { add('warning', 'mrp-unconnected', `${nm(n)}: MRP ring port ${lab(n, p)} has no cable — the ring is open.`, [n.id]); continue; }
      const o = peer(l, n.id); const on = N.get(o.node);
      if (role(on) !== 'switch' || !on.config?.mrp?.enabled) add('error', 'mrp-peer', `${nm(n)}: MRP ring port ${lab(n, p)} connects to ${nm(on)}, which is not an MRP switch. Every device in the ring must run MRP.`, [n.id, on.id], [l.id]);
      else if (![on.config.mrp.port1, on.config.mrp.port2].includes(o.port)) add('error', 'mrp-peer-port', `${nm(n)} [${lab(n, p)}] connects to ${nm(on)} port ${lab(on, o.port)}, which is not one of its MRP ring ports (${lab(on, on.config.mrp.port1)}/${lab(on, on.config.mrp.port2)}).`, [n.id, on.id], [l.id]);
    }
    if (n.config.stp?.enabled) add('info', 'mrp-stp', `${nm(n)}: RSTP is switched off while MRP runs on this switch.`, [n.id]);
    if (mrpSeen.has(n.id)) continue;
    // ring = MRP switches reachable via ring-port cables
    const ring = []; const st = [n.id];
    while (st.length) {
      const id = st.pop();
      if (mrpSeen.has(id)) continue;
      mrpSeen.add(id); ring.push(id);
      const x = N.get(id);
      for (const p of [x.config.mrp.port1, x.config.mrp.port2]) {
        const l = linkAt(id, p);
        if (!l) continue;
        const o = N.get(peer(l, id).node);
        if (role(o) === 'switch' && o.config?.mrp?.enabled) st.push(o.id);
      }
    }
    const mrms = ring.filter((id) => N.get(id).config.mrp.role === 'mrm');
    if (ring.length > 1 && mrms.length === 0) add('error', 'mrp-no-mrm', `MRP ring ${ring.map((x) => nm(N.get(x))).join(' – ')} has no ring manager (MRM). Exactly one switch must be MRM, otherwise the ring is a loop.`, ring);
    if (mrms.length > 1) add('error', 'mrp-multi-mrm', `MRP ring has ${mrms.length} managers (${mrms.map((x) => nm(N.get(x))).join(', ')}). Configure exactly one MRM; the others must be MRC.`, mrms);
    const rec = new Set(ring.map((id) => N.get(id).config.mrp.recovery || 200));
    if (rec.size > 1) add('warning', 'mrp-recovery', `MRP ring members use different recovery profiles (${[...rec].join(' / ')} ms). Use the same profile on all ring members.`, ring);
  }

  // ---------------------------------------------------------------- VLANs
  for (const n of sw) {
    const defined = new Set((n.config?.vlans || [{ id: 1 }]).map((v) => v.id));
    for (const [p, pc] of Object.entries(n.config?.ports || {})) {
      const pv = pc.pvid ?? 1;
      if (!defined.has(pv)) add('error', 'vlan-pvid', `${nm(n)} port ${p === 'lre' ? 'prp/hsr' : lab(n, p)}: PVID ${pv} is not in the VLAN database. Add VLAN ${pv} first.`, [n.id]);
      const miss = (pc.tagged || []).filter((v) => !defined.has(v));
      if (miss.length) add('error', 'vlan-tagged', `${nm(n)} port ${lab(n, p)}: tagged VLAN ${miss.join(', ')} not defined in the VLAN database.`, [n.id]);
    }
  }

  // ---------------------------------------------------------------- IP addressing
  const addrs = [];
  for (const n of N.values()) {
    const c = n.config || {};
    const entries = [];
    if (c.ip) entries.push([c.ip, role(n) === 'switch' ? 'mgmt' : role(n) === 'danp' || role(n) === 'danh' ? 'lre' : 'p1']);
    for (const [p, ic] of Object.entries(c.ifaces || {})) if (ic?.ip && !(p === 'p1' && c.ip)) entries.push([ic.ip, p]);
    for (const [val, p] of entries) {
      for (const one of String(val).split(',').map((s) => s.trim()).filter(Boolean)) {
        const r = parseCidr(one);
        if (!r || !isIp(r.ip) || r.len < 0 || r.len > 32) { add('error', 'ip-invalid', `${nm(n)}: "${one}" is not a valid IPv4 address / mask.`, [n.id]); continue; }
        if (r.len < 31) {
          const net = netOf(r.ip, r.len); const bc = net + 2 ** (32 - r.len) - 1;
          if (ipInt(r.ip) === net) add('error', 'ip-network', `${nm(n)}: ${r.ip}/${r.len} is the network address of its subnet — use a host address (e.g. ${intIp(net + 1)}).`, [n.id]);
          if (ipInt(r.ip) === bc) add('error', 'ip-broadcast', `${nm(n)}: ${r.ip}/${r.len} is the broadcast address of its subnet.`, [n.id]);
        }
        addrs.push({ n, ip: r.ip, len: r.len, port: p });
      }
    }
    if (c.gw) {
      if (!isIp(c.gw)) add('error', 'gw-invalid', `${nm(n)}: gateway "${c.gw}" is not a valid IPv4 address.`, [n.id]);
      else {
        const own = addrs.filter((a) => a.n === n);
        if (own.length && !own.some((a) => netOf(a.ip, a.len) === netOf(c.gw, a.len))) add('error', 'gw-subnet', `${nm(n)}: gateway ${c.gw} is outside its own subnet (${own.map((a) => `${a.ip}/${a.len}`).join(', ')}). The gateway can never be reached.`, [n.id]);
      }
    }
  }
  const byIp = new Map();
  for (const a of addrs) byIp.set(a.ip, [...(byIp.get(a.ip) || []), a]);
  for (const [ip, list] of byIp) {
    const owners = [...new Set(list.map((a) => a.n.id))];
    if (owners.length > 1) add('error', 'ip-duplicate', `Duplicate IP address ${ip} on ${owners.map((x) => nm(N.get(x))).join(' and ')}.`, owners);
  }
  for (const n of N.values()) {
    const gw = n.config?.gw;
    if (gw && isIp(gw) && !byIp.has(gw)) add('warning', 'gw-missing', `${nm(n)}: gateway ${gw} does not exist on any device in this lab.`, [n.id]);
  }
  // same LAN, different subnet
  const segOf = (a) => {
    const port = a.port === 'lre' ? 'p1' : a.port === 'mgmt' ? null : a.port;
    return port ? find(key(a.n, port)) : find(`sw:${a.n.id}`);
  };
  const segNets = new Map();
  for (const a of addrs) {
    if (role(a.n) === 'router') continue;
    const s = segOf(a); const net = `${intIp(netOf(a.ip, a.len))}/${a.len}`;
    if (!segNets.has(s)) segNets.set(s, new Map());
    segNets.get(s).set(net, [...(segNets.get(s).get(net) || []), a.n.id]);
  }
  for (const nets of segNets.values()) {
    if (nets.size < 2) continue;
    const parts = [...nets.entries()].map(([net, ids]) => `${net} (${[...new Set(ids)].map((x) => nm(N.get(x))).join(', ')})`);
    add('info', 'subnet-mix', `Devices on the same LAN use different subnets: ${parts.join(' vs ')}. They cannot talk to each other without a router (or put them in separate VLANs).`, [...new Set([...nets.values()].flat())]);
  }

  // ---------------------------------------------------------------- applications
  const ipOwner = (ip) => byIp.get(ip)?.[0]?.n;
  for (const n of N.values()) {
    const apps = n.config?.apps || {};
    for (const [k, srv, proto] of [['mmsClient', 'mmsServer', 'MMS'], ['modbusClient', 'modbusServer', 'Modbus/TCP']]) {
      const c = apps[k];
      if (!c?.enabled || !c.target) continue;
      const t = ipOwner(c.target);
      if (!t) add('warning', `${k}-target`, `${nm(n)}: ${proto} client target ${c.target} does not exist in this lab.`, [n.id]);
      else if (!t.config?.apps?.[srv]?.enabled) add('warning', `${k}-noserver`, `${nm(n)}: ${proto} client polls ${nm(t)} (${c.target}), but ${nm(t)} has no ${proto} server enabled.`, [n.id, t.id]);
      else {
        const mine = addrs.filter((a) => a.n === n);
        const same = mine.some((a) => netOf(a.ip, a.len) === netOf(c.target, a.len));
        if (mine.length && !same && !n.config?.gw && !(n.config?.routes || []).length) add('warning', `${k}-route`, `${nm(n)}: ${proto} target ${c.target} is in another subnet and ${nm(n)} has no gateway or route.`, [n.id, t.id]);
      }
    }
  }
  const ptp = [...N.values()].filter((n) => n.config?.ptp?.enabled);
  const doms = new Map();
  for (const n of ptp) { const d = n.config.ptp.domain ?? 0; doms.set(d, [...(doms.get(d) || []), n]); }
  for (const [d, list] of doms) {
    const gms = list.filter((n) => n.config.ptp.role === 'gm');
    const slaves = list.filter((n) => n.config.ptp.role === 'slave');
    if (gms.length > 1) add('warning', 'ptp-multi-gm', `PTP domain ${d} has ${gms.length} grandmasters (${gms.map(nm).join(', ')}); the BMCA will pick one, the others become passive.`, gms.map((n) => n.id));
    if (slaves.length && !gms.length && !list.some((n) => (n.config.ptp.role || 'auto') === 'auto')) add('warning', 'ptp-no-gm', `PTP domain ${d}: ${slaves.length} slave clock(s) but no grandmaster. Add a GPS clock or set one device as grandmaster.`, slaves.map((n) => n.id));
  }
  const dupe = (field, getter, label) => {
    const m = new Map();
    for (const n of N.values()) { const v = getter(n); if (v) m.set(v, [...(m.get(v) || []), n.id]); }
    for (const [v, ids] of m) if (ids.length > 1) add('warning', field, `${label} ${v} is used by ${ids.map((x) => nm(N.get(x))).join(', ')}. Subscribers cannot tell the streams apart.`, ids);
  };
  dupe('goose-gocb', (n) => n.config?.apps?.goosePub?.enabled && n.config.apps.goosePub.gocbRef, 'GOOSE control block');
  dupe('sv-id', (n) => n.config?.apps?.svPub?.enabled && n.config.apps.svPub.svID, 'Sampled Values svID');

  // ---------------------------------------------------------------- backend capabilities
  if (features && features.hsr === false) {
    const need = [...N.values()].filter((n) => role(n) === 'danp' || role(n) === 'danh' || (role(n) === 'switch' && mode(n) === 'hsr-redbox'));
    if (need.length) add('error', 'kernel-hsr', `The Linux kernel of this backend has no HSR/PRP module (the standard Windows WSL2 kernel is built without CONFIG_HSR). ${need.map(nm).join(', ')} need it (DANP / DANH / HSR RedBox) and will not work here. The PRP RedBox (userspace) and all other features work.`, need.map((n) => n.id));
  }

  // ---------------------------------------------------------------- misc
  for (const n of N.values()) {
    if (!links.some((l) => l.a.node === n.id || l.b.node === n.id)) add('info', 'unconnected', `${nm(n)} has no cables.`, [n.id]);
    else if (role(n) !== 'switch' && !n.config?.ip && !Object.values(n.config?.ifaces || {}).some((i) => i?.ip)) add('info', 'no-ip', `${nm(n)} has no IP address (only layer-2 traffic such as GOOSE/SV will work).`, [n.id]);
  }

  const order = { error: 0, warning: 1, info: 2 };
  return out.sort((a, b) => order[a.sev] - order[b.sev]);
}
