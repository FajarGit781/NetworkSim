// Live operational state of one device, for the GUI device manager.
import { readFile } from 'node:fs/promises';
import { CATALOG } from './catalog.js';
import { nsRun, nsBridgeTry } from './sh.js';
import { readLreTables } from './lre.js';
import { lldpSock, mrpState, appState } from './lab.js';

const json = async (p) => {
  try { return JSON.parse(await p); } catch { return null; }
};
const runJson = async (ns, cmd, args) => {
  const r = await nsRun(ns, cmd, args, { allowFail: true });
  try { return JSON.parse(r.stdout || 'null'); } catch { return null; }
};

export async function nodeStatus(lab, id) {
  const node = lab.nodes.get(id);
  if (!node) throw new Error(`no node ${id}`);
  const ns = lab.nsOf(id);
  const cat = CATALOG[node.type];
  const out = { id, type: node.type, role: cat.role, model: cat.model };

  const [links, addrs, routes] = await Promise.all([
    runJson(ns, 'ip', ['-j', '-s', '-d', 'link', 'show']),
    runJson(ns, 'ip', ['-j', 'addr', 'show']),
    runJson(ns, 'ip', ['-j', 'route', 'show']),
  ]);
  out.interfaces = (links || []).filter((l) => l.ifname !== 'lo').map((l) => ({
    name: l.ifname, kind: l.linkinfo?.info_kind || 'ethernet', mac: l.address, mtu: l.mtu,
    oper: l.operstate, flags: l.flags, master: l.master,
    rx: l.stats64?.rx, tx: l.stats64?.tx,
    addrs: (addrs || []).find((a) => a.ifname === l.ifname)?.addr_info?.filter((a) => a.family === 'inet').map((a) => `${a.local}/${a.prefixlen}`) || [],
  }));
  out.routes = (routes || []).map((r) => ({ dst: r.dst, via: r.gateway, dev: r.dev, proto: r.protocol }));

  if (cat.role === 'switch') {
    const br = (links || []).find((l) => l.ifname === 'br0');
    const d = br?.linkinfo?.info_data || {};
    out.bridge = {
      stp: d.stp_state === 1, bridgeId: d.bridge_id, rootId: d.root_id, rootPort: d.root_port,
      rootPathCost: d.root_path_cost, topologyChange: d.topology_change, tcnTimer: d.tcn_timer,
      helloTime: d.hello_time, maxAge: d.max_age, forwardDelay: d.forward_delay, ageingTime: d.ageing_time,
      priority: d.priority, mcastSnooping: d.mcast_snooping,
    };
    const brLinks = await nsBridgeTry(ns, '-j', '-d', 'link', 'show');
    let bl = [];
    try { bl = JSON.parse(brLinks.stdout || '[]'); } catch { /* */ }
    out.bridgePorts = bl.map((b) => ({ name: b.ifname, state: b.state, cost: b.cost, priority: b.priority, learning: b.learning, flood: b.flood }));
    const fdb = await nsBridgeTry(ns, '-j', 'fdb', 'show', 'br', 'br0');
    try {
      out.fdb = JSON.parse(fdb.stdout || '[]')
        .filter((e) => e.ifname && !(e.flags || []).includes('self'))
        .map((e) => ({ mac: e.mac, vlan: e.vlan, port: e.ifname, type: e.state === 'static' || e.state === 'permanent' ? 'static' : 'learned' }));
    } catch { out.fdb = []; }
    const vl = await nsBridgeTry(ns, '-j', 'vlan', 'show');
    try { out.vlanTable = JSON.parse(vl.stdout || '[]'); } catch { out.vlanTable = []; }
    if (node.config.mrp?.enabled) out.mrp = await json(readFile(mrpState(id), 'utf8'));
  }

  if (node.config.lldp) {
    const n = await runJson(ns, 'lldpcli', ['-u', lldpSock(id), '-f', 'json', 'show', 'neighbors']);
    const ifs = n?.lldp?.interface;
    const list = Array.isArray(ifs) ? ifs : ifs ? Object.entries(ifs).map(([k, v]) => ({ [k]: v })) : [];
    out.lldp = [];
    for (const entry of list) {
      for (const [ifname, v] of Object.entries(entry)) {
        const chassis = v.chassis || {};
        const cname = Object.keys(chassis)[0];
        const c = chassis[cname] || {};
        out.lldp.push({
          local: ifname, system: cname, descr: c.descr, mgmt: c['mgmt-ip'],
          port: v.port?.id?.value || v.port?.descr, portDescr: v.port?.descr, ttl: v.port?.ttl,
        });
      }
    }
  }

  const hasLre = cat.role === 'danp' || cat.role === 'danh' || (cat.role === 'switch' && node.config.mode !== 'switch');
  if (hasLre) out.lre = await readLreTables(lab, id);
  if (cat.role !== 'switch') {
    out.apps = await json(readFile(appState(id), 'utf8'));
    out.ptp = lab.ptp.get(id) || null;
  }
  return out;
}

export async function nodeExec(lab, id, { tool, target, count }) {
  const ns = lab.nsOf(id);
  const safe = String(target || '').trim();
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(safe)) throw new Error('target must be an IP address');
  if (tool === 'ping') {
    const r = await nsRun(ns, 'ping', ['-c', String(Math.min(20, Number(count) || 4)), '-i', '0.2', '-W', '1', safe], { allowFail: true });
    return { output: (r.stdout + r.stderr).trim() };
  }
  if (tool === 'traceroute') {
    const r = await nsRun(ns, 'traceroute', ['-n', '-w', '1', '-q', '1', '-m', '15', safe], { allowFail: true });
    return { output: (r.stdout + r.stderr).trim() };
  }
  if (tool === 'arping') {
    const r = await nsRun(ns, 'ip', ['neigh', 'show'], { allowFail: true });
    return { output: r.stdout.trim() };
  }
  throw new Error(`unknown tool ${tool}`);
}
