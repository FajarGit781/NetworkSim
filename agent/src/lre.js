// Read the kernel LRE (PRP/HSR) state of a node: the DAN/VDAN node table comes from
// the hsr driver's debugfs; the proxy node table is the set of MACs the RedBox has
// learned behind its interlink (bridge FDB on non-LRE ports).
import { readFile } from 'node:fs/promises';
import { CATALOG } from './catalog.js';
import { nsBridgeTry, nsIpJson } from './sh.js';
import { stateFile } from './lab.js';

const DEBUGFS = '/sys/kernel/debug/hsr';
const MAC_RE = /([0-9a-f]{2}(?::[0-9a-f]{2}){5})/gi;

export async function readNodeTable(lreDev) {
  let text;
  try {
    text = await readFile(`${DEBUGFS}/${lreDev}/node_table`, 'utf8');
  } catch {
    return { nodes: [], note: '(node table unavailable: debugfs not mounted or LRE not active)' };
  }
  const nodes = [];
  for (const line of text.split('\n')) {
    const macs = line.match(MAC_RE);
    if (!macs) continue;
    const nums = line.replace(MAC_RE, '').split(/[\s,]+/).filter((x) => /^\d+$/.test(x)).map(Number);
    // node_table layout: MacAddrA, MacAddrB, time_in[A], time_in[B], AddrB port, SAN-A, SAN-B, SAN-RedBox, DAN
    nodes.push({
      mac: macs[0],
      macB: macs[1] && macs[1] !== '00:00:00:00:00:00' ? macs[1] : null,
      lastSeenA: nums[0] ?? '-',
      lastSeenB: nums[1] ?? '-',
      raw: line.trim(),
    });
  }
  return { nodes, raw: text };
}

export async function readLreTables(lab, nodeId) {
  const node = lab.nodes.get(nodeId);
  const cat = CATALOG[node.type];
  const ns = lab.nsOf(nodeId);
  const lre = lab.lreOf(nodeId);
  const hasLre = cat.role === 'danp' || cat.role === 'danh' || (cat.role === 'switch' && node.config.mode !== 'switch');
  if (!hasLre) return { nodes: [], proxy: [], stats: null, note: '(no PRP/HSR on this node)' };

  if (cat.role === 'switch' && node.config.mode === 'prp-redbox') {
    // userspace LRE publishes its own tables
    try {
      const st = JSON.parse(await readFile(stateFile(nodeId), 'utf8'));
      return { nodes: st.nodes, proxy: st.proxy, stats: st.stats, lreStats: true, note: '' };
    } catch {
      return { nodes: [], proxy: [], stats: null, note: '(PRP RedBox starting…)' };
    }
  }

  const { nodes, note } = await readNodeTable(lre);

  let proxy = [];
  if (cat.role === 'switch') {
    const r = await nsBridgeTry(ns, '-j', 'fdb', 'show', 'br', 'br0');
    try {
      proxy = JSON.parse(r.stdout || '[]')
        .filter((e) => e.ifname && e.ifname !== 'ilbr' && !(e.flags || []).includes('self') && e.state !== 'permanent')
        .map((e) => e.mac);
    } catch { /* ignore */ }
    proxy = [...new Set(proxy)];
  }

  const links = await nsIpJson(ns, 'link', 'show');
  const s = (n) => links.find((l) => l.ifname === n)?.stats64 ?? null;
  const stats = { portA: s('p1'), portB: s('p2'), lre: s(lre), interlink: s('il0') };
  return { nodes, proxy, stats, note };
}
