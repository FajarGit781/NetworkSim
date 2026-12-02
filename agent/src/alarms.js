// Runtime alarm monitor: watches the running lab and raises / clears alarms like a
// SCADA alarm list (active -> cleared, acknowledge). Checks every 2 s:
//   - broadcast storm / L2 loop (port packet rate) and MAC flapping between ports
//   - cut cables, PRP LAN A/B loss, HSR ring open, MRP ring open
//   - GOOSE TAL expiry, MMS / Modbus client failures, PTP not synchronised
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { CATALOG } from './catalog.js';
import { nsBridgeTry } from './sh.js';
import { appState, mrpState } from './lab.js';

const STORM_PPS = 25000;            // far above legit traffic (a 9-2LE stream is 4000 pps)
const FLAP_WINDOW_MS = 10000;
const FLAP_COUNT = 4;
const PTP_GRACE_MS = 25000;

const readJson = async (p) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };

export class AlarmMonitor extends EventEmitter {
  constructor(lab) {
    super();
    this.lab = lab;
    this.active = new Map();     // key -> alarm
    this.history = [];           // cleared alarms, newest first
    this.prev = null;            // previous stats sample
    this.fdbPrev = new Map();    // node -> Map(mac@vlan -> port)
    this.flaps = new Map();      // node|mac -> [timestamps]
    this.started = new Map();    // node -> first seen running (ms)
    this.seq = 0;
    this.timer = setInterval(() => this.tick().catch(() => {}), 2000);
  }

  list() {
    return { active: [...this.active.values()].sort((a, b) => b.raised - a.raised), history: this.history.slice(0, 100) };
  }

  ack(id) {
    for (const a of this.active.values()) if (id === 'all' || a.id === id) a.acked = true;
    this.emit('changed');
  }

  clearAll() {
    this.active.clear(); this.history = []; this.prev = null; this.fdbPrev.clear(); this.flaps.clear(); this.started.clear();
    this.emit('changed');
  }

  async tick() {
    const lab = this.lab;
    if (!lab.running.size) { if (this.active.size) this.clearAll(); return; }
    const now = Date.now();
    const seen = new Set();
    let changed = false;
    const raise = (key, severity, source, text) => {
      seen.add(key);
      const a = this.active.get(key);
      if (a) { a.text = text; a.last = now; return; }
      this.active.set(key, { id: `a${++this.seq}`, key, severity, source, text, raised: now, last: now, acked: false });
      changed = true;
      this.emit('raised', this.active.get(key));
    };
    const name = (id) => lab.nodes.get(id)?.name || id;
    const label = (id, port) => {
      const n = lab.nodes.get(id);
      return n ? (lab.ports(n).find((p) => p.id === port)?.label ?? port) : port;
    };

    // ---- port rates: broadcast storm / loop
    const stats = await lab.stats();
    if (this.prev) {
      const dt = (stats.t - this.prev.t) / 1000;
      for (const [id, ports] of Object.entries(stats.nodes)) {
        const role = CATALOG[lab.nodes.get(id)?.type]?.role;
        if (role !== 'switch') continue;
        for (const [p, s] of Object.entries(ports)) {
          const before = this.prev.nodes[id]?.[p];
          if (!before || dt <= 0) continue;
          const pps = Math.round((s.rxp - before.rxp) / dt);
          if (pps > STORM_PPS) {
            raise(`storm:${id}:${p}`, 'critical', id,
              `Broadcast storm on ${name(id)} port ${label(id, p)} (${pps.toLocaleString()} frames/s) — probable layer-2 loop. Enable RSTP/MRP or remove the redundant cable.`);
          }
        }
      }
    }
    this.prev = stats;

    // ---- MAC flapping (same MAC learned on different ports)
    for (const id of lab.running) {
      const node = lab.nodes.get(id);
      if (CATALOG[node?.type]?.role !== 'switch') continue;
      const r = await nsBridgeTry(lab.nsOf(id), '-j', 'fdb', 'show', 'br', 'br0');
      let rows = [];
      try { rows = JSON.parse(r.stdout || '[]'); } catch { /* */ }
      const cur = new Map();
      for (const e of rows) if (e.ifname && !(e.flags || []).includes('self') && e.state !== 'permanent') cur.set(`${e.mac}@${e.vlan ?? ''}`, e.ifname);
      const old = this.fdbPrev.get(id);
      if (old) {
        for (const [k, port] of cur) {
          const was = old.get(k);
          if (was && was !== port) {
            const fk = `${id}|${k}`;
            const ts = (this.flaps.get(fk) || []).filter((t) => now - t < FLAP_WINDOW_MS);
            ts.push(now);
            this.flaps.set(fk, ts);
            if (ts.length >= FLAP_COUNT) {
              raise(`flap:${id}:${k}`, 'major', id, `MAC flapping on ${name(id)}: ${k.split('@')[0]} moves between ${label(id, was)} and ${label(id, port)} — loop in the network.`);
            }
          }
        }
      }
      for (const [fk, ts] of this.flaps) {
        if (fk.startsWith(`${id}|`) && ts.some((t) => now - t < FLAP_WINDOW_MS)) {
          const k = fk.split('|')[1];
          if (this.active.has(`flap:${id}:${k}`)) seen.add(`flap:${id}:${k}`);
        }
      }
      this.fdbPrev.set(id, cur);
    }

    // ---- cables and redundancy
    for (const l of lab.links.values()) {
      if (l.up !== false) continue;
      raise(`cut:${l.id}`, 'warning', l.id, `Cable ${name(l.a.node)} [${label(l.a.node, l.a.port)}] – ${name(l.b.node)} [${label(l.b.node, l.b.port)}] is cut.`);
    }
    const linkOf = (id, port) => [...lab.links.values()].find((l) => (l.a.node === id && l.a.port === port) || (l.b.node === id && l.b.port === port));
    for (const id of lab.running) {
      const node = lab.nodes.get(id);
      if (!node) continue;
      const cat = CATALOG[node.type];
      const mode = node.config.mode;
      const isPrp = cat.role === 'danp' || (cat.role === 'switch' && mode === 'prp-redbox');
      const isHsr = cat.role === 'danh' || (cat.role === 'switch' && mode === 'hsr-redbox');
      if (isPrp || isHsr) {
        const ports = stats.nodes[id] || {};
        const conn = ['p1', 'p2'].filter((p) => linkOf(id, p));
        const down = conn.filter((p) => ports[p]?.oper !== 'up' || linkOf(id, p)?.up === false);
        if (conn.length === 2 && down.length === 1) {
          if (isPrp) raise(`prp:${id}`, 'major', id, `${name(id)}: PRP ${down[0] === 'p1' ? 'LAN A' : 'LAN B'} lost — running on ${down[0] === 'p1' ? 'LAN B' : 'LAN A'} only, no redundancy left.`);
          else raise(`hsr:${id}`, 'major', id, `${name(id)}: HSR ring open at port ${label(id, down[0])} — traffic only in one direction, no redundancy left.`);
        } else if (conn.length === 2 && down.length === 2) {
          raise(`lre:${id}`, 'critical', id, `${name(id)}: both ${isPrp ? 'PRP LANs' : 'HSR ring ports'} down — device isolated.`);
        }
      }
      if (cat.role === 'switch' && node.config.mrp?.enabled && node.config.mrp.role === 'mrm') {
        const m = await readJson(mrpState(id));
        if (m?.ring === 'open') raise(`mrp:${id}`, 'major', id, `MRP ring managed by ${name(id)} is OPEN — secondary port forwarding, no redundancy left.`);
      }

      // ---- applications
      if (cat.role === 'switch') continue;
      if (!this.started.has(id)) this.started.set(id, now);
      const st = await readJson(appState(id));
      if (st) {
        for (const g of st.gooseSub || []) {
          if (!g.valid) raise(`goose:${id}:${g.gocbRef}`, 'major', id, `${name(id)}: GOOSE ${g.goID || g.gocbRef} not received within TAL (${g.tal} ms) — publisher lost.`);
        }
        const mc = st.mmsClient;
        if (mc?.error && now - this.started.get(id) > 8000) raise(`mms:${id}`, 'major', id, `${name(id)}: MMS association to ${mc.target} failed — ${mc.error}.`);
        const bc = st.modbusClient;
        if (bc?.error && now - this.started.get(id) > 8000) raise(`modbus:${id}`, 'warning', id, `${name(id)}: Modbus/TCP polling of ${bc.target} failing — ${bc.error}.`);
        if (st.mmsServer?.trip) raise(`trip:${id}`, 'critical', id, `${name(id)}: protection TRIP (PTRC1.Tr.general).`);
      }
      const ptp = lab.ptp.get(id);
      if (ptp && ptp.role === 'slave' && now - this.started.get(id) > PTP_GRACE_MS && !['SLAVE', 'UNCALIBRATED'].includes(ptp.state)) {
        raise(`ptp:${id}`, 'warning', id, `${name(id)}: PTP not synchronised (state ${ptp.state}) — no grandmaster reachable.`);
      }
    }

    // ---- clear alarms whose condition is gone
    for (const [k, a] of this.active) {
      if (seen.has(k)) continue;
      this.active.delete(k);
      this.history.unshift({ ...a, cleared: now });
      changed = true;
    }
    this.history = this.history.slice(0, 200);
    for (const id of [...this.started.keys()]) if (!lab.running.has(id)) this.started.delete(id);
    if (changed) this.emit('changed');
  }
}
