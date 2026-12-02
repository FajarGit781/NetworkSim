// The running lab: nodes are network namespaces, links are veth pairs.
// The GUI sends the desired topology; the lab reconciles toward it.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { CATALOG, portsOf, defaultSwitchConfig, defaultHostConfig, deepMerge } from './catalog.js';
import { cidrList, toCidr } from './ipaddr.js';
import {
  log, ip, ipTry, nsIp, nsIpTry, nsBridge, nsBridgeTry, nsRun, nsIpJson, run,
} from './sh.js';

const NS_PREFIX = `${process.env.NETSIM_PREFIX || 'nsim'}_`;
const VETH = process.env.NETSIM_VETH || 'vx';
const nsName = (id) => `${NS_PREFIX}${id}`;
const lreName = (id) => `lre_${id}`.slice(0, 15);
const ifName = (portId) => portId;          // inside a namespace ports are just p1..pN
const PRP_REDBOX = fileURLToPath(new URL('../lre/prp_redbox.py', import.meta.url));
const MRP_DAEMON = fileURLToPath(new URL('../lre/mrp.py', import.meta.url));
const IED_APP = fileURLToPath(new URL('../proto/ied.py', import.meta.url));
const STATE_DIR = '/var/lib/netsim';
export const stateFile = (id) => `${STATE_DIR}/redbox_${NS_PREFIX}${id}.json`;
export const lldpSock = (id) => `${STATE_DIR}/lldp_${NS_PREFIX}${id}.sock`;
export const mrpState = (id) => `${STATE_DIR}/mrp_${NS_PREFIX}${id}.json`;
export const appState = (id) => `${STATE_DIR}/app_${NS_PREFIX}${id}.json`;
mkdirSync(STATE_DIR, { recursive: true });

const sanitizeId = (id) => {
  if (!/^[a-zA-Z0-9]{1,8}$/.test(id)) throw new Error(`invalid id "${id}" (1-8 alphanumerics)`);
  return id;
};
// LAN-side MTU of infrastructure ports (switches, RedBoxes, DAN ports A/B). PRP adds a 6-byte
// trailer and HSR a 6-byte tag to full-size frames, so the LANs must carry > 1500 bytes
// (HiOS allows 1518–1530). IP interfaces of end devices stay at 1500.
const LAN_MTU = 1530;
const SPEED_MBIT = { 10: 10, 100: 100, 1000: 1000 };


export class Lab extends EventEmitter {
  constructor() {
    super();
    this.nodes = new Map();   // id -> { id, type, name, config }
    this.links = new Map();   // id -> { id, a:{node,port}, b:{node,port}, up, netem }
    this.running = new Set(); // node ids that have been built
    this.procs = new Map();   // node id -> [child processes] (PRP RedBox LRE, lldpd, MRP, apps, ptp4l)
    this.appProcs = new Map(); // node id -> ied.py child (commands via stdin)
    this.ptp = new Map();      // node id -> { state, offset, delay, log[] }
    this.queue = Promise.resolve();
  }

  /** Serialize all mutations: netlink operations must not interleave. */
  serial(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  snapshot() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({ ...n, running: this.running.has(n.id) })),
      links: [...this.links.values()],
    };
  }

  ports(node) { return portsOf(node.type, node.config); }

  // ---------- topology reconciliation ----------

  /** Replace the whole desired topology; build/destroy only what changed. */
  sync(topo) {
    return this.serial(async () => {
      const wantNodes = new Map((topo.nodes || []).map((n) => [sanitizeId(n.id), n]));
      const wantLinks = new Map((topo.links || []).map((l) => [sanitizeId(l.id), l]));

      for (const [id, l] of this.links) {
        const w = wantLinks.get(id);
        if (!w || w.a.node !== l.a.node || w.a.port !== l.a.port || w.b.node !== l.b.node || w.b.port !== l.b.port) {
          await this.#destroyLink(l);
          this.links.delete(id);
        }
      }
      for (const [id, n] of this.nodes) {
        const w = wantNodes.get(id);
        if (!w || w.type !== n.type) {
          await this.#destroyNode(n);
          this.nodes.delete(id);
        }
      }
      const errors = [];
      for (const [id, w] of wantNodes) {
        if (!CATALOG[w.type]) throw new Error(`unknown device type ${w.type}`);
        const cur = this.nodes.get(id);
        try {
          if (!cur) {
            const node = { id, type: w.type, name: w.name, config: this.#withDefaults(w.type, w.config) };
            this.nodes.set(id, node);
            await this.#buildNode(node);
          } else {
            const cfg = this.#withDefaults(w.type, w.config);
            const renamed = cur.name !== w.name;
            cur.name = w.name;
            if (JSON.stringify(cfg) !== JSON.stringify(cur.config)) {
              const prev = cur.config;
              cur.config = cfg;
              try { await this.#reconfigureNode(cur); } catch (e) { cur.config = prev; await this.#reconfigureNode(cur).catch(() => {}); throw e; }
            } else if (renamed) await this.#restartLldp(cur);
          }
        } catch (e) { errors.push(`${w.name || id}: ${e.message}`); }
      }
      for (const [id, w] of wantLinks) {
        const cur = this.links.get(id);
        try {
          if (!cur) {
            const link = { up: true, netem: null, ...w };
            this.links.set(id, link);
            try { await this.#buildLink(link); } catch (e) { this.links.delete(id); throw e; }
          } else {
            if (w.up !== undefined && w.up !== cur.up) await this.#setLinkUp(cur, w.up);
            if (JSON.stringify(w.netem ?? null) !== JSON.stringify(cur.netem ?? null)) {
              cur.netem = w.netem ?? null;
              for (const end of [cur.a, cur.b]) await this.#applyTc(this.nodes.get(end.node), end.port);
            }
          }
        } catch (e) { errors.push(`link ${id}: ${e.message}`); }
      }
      this.emit('changed');
      if (errors.length) throw new Error(errors.join('; '));
      return this.snapshot();
    });
  }

  setLinkUp(id, up) {
    return this.serial(async () => {
      const l = this.links.get(id);
      if (!l) throw new Error(`no link ${id}`);
      await this.#setLinkUp(l, up);
      this.emit('changed');
    });
  }

  /** Change a node's config (used by the device CLI and the device manager). */
  updateConfig(id, mutate) {
    return this.serial(async () => {
      const n = this.nodes.get(id);
      if (!n) throw new Error(`no node ${id}`);
      const next = structuredClone(n.config);
      mutate(next);
      const prev = n.config;
      n.config = this.#withDefaults(n.type, next);
      try { await this.#reconfigureNode(n); } catch (e) { n.config = prev; await this.#reconfigureNode(n).catch(() => {}); throw e; }
      this.emit('changed');
      return n.config;
    });
  }

  async destroyAll() {
    return this.serial(async () => {
      for (const id of [...this.procs.keys()]) this.#stopProcs(id);
      await run('pkill', ['-f', `lldpd -d -k -u ${STATE_DIR}/lldp_${NS_PREFIX}`], { allowFail: true });
      const r = await run('ip', ['netns', 'list'], { allowFail: true });
      for (const line of r.stdout.split('\n')) {
        const ns = line.split(' ')[0];
        if (!ns.startsWith(NS_PREFIX)) continue;
        // kill every process still living in the namespace (also orphans of a previous agent run:
        // apps, ptp4l, MRP, RedBox LRE) before deleting it
        const pids = (await run('ip', ['netns', 'pids', ns], { allowFail: true })).stdout.split(/\s+/).filter(Boolean);
        if (pids.length) await run('kill', ['-9', ...pids], { allowFail: true });
        await run('ip', ['netns', 'del', ns], { allowFail: true });
      }
      const links = await run('ip', ['-o', 'link', 'show'], { allowFail: true });
      for (const m of links.stdout.matchAll(new RegExp(`^\\d+: (${VETH}[a-zA-Z0-9]+)[@:]`, 'gm'))) await ipTry('link', 'del', m[1]);
      this.nodes.clear(); this.links.clear(); this.running.clear();
      this.emit('changed');
    });
  }

  // ---------- nodes ----------

  #withDefaults(type, cfg = {}) {
    const c = CATALOG[type];
    const base = c.role === 'switch' ? defaultSwitchConfig(type) : defaultHostConfig(type);
    const out = deepMerge(base, cfg || {});
    if (c.role === 'switch' && !c.modes.includes(out.mode)) out.mode = c.modes[0];
    return out;
  }

  async #buildNode(node) {
    const ns = nsName(node.id);
    await run('ip', ['netns', 'del', ns], { allowFail: true });
    await ip('netns', 'add', ns);
    await nsIp(ns, 'link', 'set', 'lo', 'up');
    await nsRun(ns, 'sysctl', ['-qw', 'net.ipv6.conf.all.disable_ipv6=0'], { allowFail: true });
    for (const p of this.ports(node)) await this.#ensurePlaceholder(ns, p.id);
    this.running.add(node.id);
    await this.#applyNodeConfig(node);
    log(`node ${node.id} (${node.type}) up`);
  }

  async #destroyNode(node) {
    for (const l of this.links.values()) {
      if (l.a.node === node.id || l.b.node === node.id) await this.#destroyLink(l);
    }
    this.#stopProcs(node.id);
    await run('ip', ['netns', 'del', nsName(node.id)], { allowFail: true });
    this.running.delete(node.id);
    log(`node ${node.id} removed`);
  }

  async #ensurePlaceholder(ns, port) {
    const r = await nsIpTry(ns, 'link', 'show', ifName(port));
    if (!r.ok) {
      await nsIp(ns, 'link', 'add', ifName(port), 'type', 'dummy');
      await nsIp(ns, 'link', 'set', ifName(port), 'up');
    }
  }

  /** Make the namespace's port set match the configured port count. */
  async #syncPortSet(node) {
    const ns = nsName(node.id);
    const want = new Set(this.ports(node).map((p) => p.id));
    for (const p of want) await this.#ensurePlaceholder(ns, p);
    const links = await nsIpJson(ns, 'link', 'show');
    for (const l of links) {
      if (/^p\d+$/.test(l.ifname) && !want.has(l.ifname)) {
        const used = [...this.links.values()].some((k) => (k.a.node === node.id && k.a.port === l.ifname) || (k.b.node === node.id && k.b.port === l.ifname));
        if (used) throw new Error(`port ${l.ifname} is cabled; remove the cable before reducing the port count`);
        await nsIpTry(ns, 'link', 'del', l.ifname);
      }
    }
  }

  /** Tear down the node's L2/L3 personality (LRE, bridge, IPs, tc), keeping ports. */
  async #resetNode(node) {
    const ns = nsName(node.id);
    this.#stopProcs(node.id);
    await nsIpTry(ns, 'link', 'del', lreName(node.id));
    await nsIpTry(ns, 'link', 'del', 'br0');
    await nsIpTry(ns, 'link', 'del', 'il0');   // deletes il0/ilbr pair
    const links = await nsIpJson(ns, 'link', 'show');
    for (const l of links) {
      if (l.link_type === 'loopback') continue;
      if (l.linkinfo?.info_kind === 'vlan') { await nsIpTry(ns, 'link', 'del', l.ifname); continue; }
      await nsIpTry(ns, 'link', 'set', l.ifname, 'nomaster');
      await nsIpTry(ns, 'addr', 'flush', 'dev', l.ifname);
      await nsIpTry(ns, 'link', 'set', l.ifname, 'promisc', 'off');
      await nsRun(ns, 'tc', ['qdisc', 'del', 'dev', l.ifname, 'clsact'], { allowFail: true });
    }
    await nsIpTry(ns, 'route', 'flush', 'table', 'main');
  }

  async #reconfigureNode(node) {
    if (!this.running.has(node.id)) return;
    await this.#syncPortSet(node);
    await this.#resetNode(node);
    await this.#applyNodeConfig(node);
    // re-assert cut cables: reconfiguration brings ports back up
    for (const l of this.links.values()) {
      if (l.up === false && (l.a.node === node.id || l.b.node === node.id)) await this.#setLinkUp(l, false);
    }
  }

  async #applyNodeConfig(node) {
    const ns = nsName(node.id);
    const cat = CATALOG[node.type];
    const cfg = node.config;
    const ports = this.ports(node);

    if (cat.role === 'host' || cat.role === 'router') {
      for (const p of ports) {
        const ic = cfg.ifaces?.[p.id] || {};
        const ipAddr = p.id === 'p1' && cat.role === 'host' ? (cfg.ip || ic.ip) : ic.ip;
        await this.#applyIface(ns, ifName(p.id), { ...ic, ip: ipAddr, enabled: ic.enabled });
      }
      await nsRun(ns, 'sysctl', ['-qw', `net.ipv4.ip_forward=${cat.role === 'router' || cfg.ipForward ? 1 : 0}`]);
      await this.#applyRoutes(ns, cfg);
      for (const p of ports) await this.#applyTc(node, p.id);
      if (cfg.lldp) await this.#startLldp(node, ports.map((p) => p.id));
      await this.#startApps(node, 'p1');
      return;
    }

    if (cat.role === 'danp' || cat.role === 'danh') {
      const lre = lreName(node.id);
      for (const p of ['p1', 'p2']) await nsIpTry(ns, 'link', 'set', p, 'mtu', String(LAN_MTU));
      await this.#createLre(ns, lre, cat.role === 'danp' ? 'prp' : 'hsr', {
        supervision: cfg.supervision ?? 0, hsrVersion: cfg.hsrVersion ?? 1,
      });
      await this.#applyIface(ns, lre, { ip: cfg.ip, vlans: cfg.ifaces?.lre?.vlans, mtu: cfg.ifaces?.lre?.mtu ?? 1500 });
      await this.#applyRoutes(ns, cfg);
      for (const p of ports) await this.#applyTc(node, p.id);
      // HSR/PRP devices have no software TX timestamps: run PTP on ports A/B (doubly attached clock, IEC 62439-3 Annex C)
      await this.#startApps(node, lre, ports.map((p) => p.id));
      return;
    }

    // ----- switch role -----
    const stp = cfg.stp;
    const brArgs = ['link', 'add', 'br0', 'type', 'bridge', 'vlan_filtering', '1',
      'stp_state', stp.enabled && !cfg.mrp?.enabled ? '1' : '0',
      'priority', String(Math.round((stp.priority ?? 32768) / 4096) * 4096 >> 0),
      'hello_time', String(Math.round((stp.helloTime ?? 2) * 100)),
      'max_age', String(Math.round((stp.maxAge ?? 20) * 100)),
      'forward_delay', String(Math.round((stp.forwardDelay ?? 15) * 100)),
      'ageing_time', String(Math.round((cfg.mac?.agingTime ?? 300) * 100)),
      'mcast_snooping', cfg.igmpSnooping ? '1' : '0'];
    await nsIp(ns, ...brArgs);
    for (const p of ports) await nsIpTry(ns, 'link', 'set', ifName(p.id), 'mtu', String(LAN_MTU));
    const bridgePorts = [];
    const lrePorts = new Set(cfg.mode !== 'switch' ? cat.lrePorts : []);

    if (cfg.mode === 'prp-redbox' || cfg.mode === 'hsr-redbox') {
      const lre = lreName(node.id);
      await nsIp(ns, 'link', 'add', 'il0', 'type', 'veth', 'peer', 'name', 'ilbr');
      for (const d of ['il0', 'ilbr']) await nsRun(ns, 'ethtool', ['-K', d, 'tx', 'off'], { allowFail: true });
      await nsIp(ns, 'link', 'set', 'il0', 'up');
      if (cfg.mode === 'hsr-redbox') {
        await this.#createLre(ns, lre, 'hsr', {
          supervision: cfg.lre.supervision, hsrVersion: cfg.lre.hsrVersion, interlink: 'il0',
          portA: cfg.lre.portA, portB: cfg.lre.portB,
        });
      } else {
        await this.#startPrpRedbox(node, ns);   // Linux has no PRP interlink: userspace LRE
      }
      bridgePorts.push({ dev: 'ilbr', key: 'lre' });
    }
    for (const p of ports) if (!lrePorts.has(p.id)) bridgePorts.push({ dev: ifName(p.id), key: p.id });

    for (const bp of bridgePorts) {
      const pc = cfg.ports[bp.key] || {};
      await nsIp(ns, 'link', 'set', bp.dev, 'master', 'br0');
      await nsIp(ns, 'link', 'set', bp.dev, pc.enabled === false ? 'down' : 'up');
      await this.#applyPortVlans(ns, bp.dev, pc, cfg);
      const linkArgs = ['link', 'set', 'dev', bp.dev,
        'learning', pc.learning === false ? 'off' : 'on',
        'flood', pc.flood === false ? 'off' : 'on'];
      if (stp.enabled && !cfg.mrp?.enabled) {
        if (pc.stpCost) linkArgs.push('cost', String(pc.stpCost));
        if (pc.stpPriority !== undefined) linkArgs.push('priority', String(Math.max(0, Math.min(63, Math.round(pc.stpPriority / 16)))));
      }
      await nsBridgeTry(ns, ...linkArgs);
      if (bp.dev !== 'ilbr') await this.#applyTc(node, bp.key);
    }
    await nsIp(ns, 'link', 'set', 'br0', 'up');

    // static MAC entries
    for (const s of cfg.mac?.static || []) {
      const dev = s.port === 'lre' ? 'ilbr' : ifName(s.port);
      if (!s.mac || !bridgePorts.some((b) => b.dev === dev)) continue;
      await nsBridgeTry(ns, 'fdb', 'replace', s.mac, 'dev', dev, 'master', 'static', 'vlan', String(s.vlan || 1));
    }

    // port mirroring (tc mirred on clsact)
    const m = cfg.mirror;
    if (m?.enabled && m.dest && m.sources?.length) {
      for (const src of m.sources) {
        if (src === m.dest) continue;
        const dev = ifName(src);
        await nsRun(ns, 'tc', ['qdisc', 'replace', 'dev', dev, 'clsact'], { allowFail: true });
        for (const dir of m.direction === 'rx' ? ['ingress'] : m.direction === 'tx' ? ['egress'] : ['ingress', 'egress']) {
          await nsRun(ns, 'tc', ['filter', 'add', 'dev', dev, dir, 'pref', '10', 'matchall',
            'action', 'mirred', 'egress', 'mirror', 'dev', ifName(m.dest)], { allowFail: true });
        }
      }
    }

    // management interface on mgmt VLAN
    const mv = cfg.mgmtVlan || 1;
    await nsBridgeTry(ns, 'vlan', 'del', 'dev', 'br0', 'vid', '1', 'self');
    await nsBridge(ns, 'vlan', 'add', 'dev', 'br0', 'vid', String(mv), 'pvid', 'untagged', 'self');
    await this.#applyIface(ns, 'br0', { ip: cfg.ip, mtu: 1500 });
    await this.#applyRoutes(ns, cfg);
    if (cfg.mrp?.enabled) await this.#startMrp(node, bridgePorts.map((b) => b.key));
    if (cfg.lldp) await this.#startLldp(node, [...bridgePorts.filter((b) => b.dev !== 'ilbr').map((b) => b.dev), ...lrePorts]);
  }

  async #applyPortVlans(ns, dev, pc, cfg) {
    const known = new Set(cfg.vlans.map((v) => v.id));
    const pvid = pc.pvid ?? 1;
    const accept = pc.acceptFrames || 'all';
    const tagged = accept === 'untagged' ? [] : (pc.tagged || []).filter((v) => known.has(v) && v !== pvid);
    const untagged = (pc.untagged ?? [pvid]).filter((v) => known.has(v));
    await nsBridgeTry(ns, 'vlan', 'del', 'dev', dev, 'vid', '1');
    if (known.has(pvid) && accept !== 'tagged') await nsBridge(ns, 'vlan', 'add', 'dev', dev, 'vid', String(pvid), 'pvid', 'untagged');
    else if (known.has(pvid) && accept === 'tagged') await nsBridge(ns, 'vlan', 'add', 'dev', dev, 'vid', String(pvid));
    for (const v of untagged) if (v !== pvid) await nsBridge(ns, 'vlan', 'add', 'dev', dev, 'vid', String(v), 'untagged');
    for (const v of tagged) await nsBridge(ns, 'vlan', 'add', 'dev', dev, 'vid', String(v));
  }

  async #createLre(ns, name, proto, { supervision = 0, hsrVersion = 1, interlink, portA = true, portB = true }) {
    const args = ['link', 'add', name, 'type', 'hsr', 'slave1', 'p1', 'slave2', 'p2',
      'supervision', String(supervision)];
    if (interlink) args.push('interlink', interlink);
    if (proto === 'prp') args.push('proto', '1');
    else args.push('version', String(hsrVersion));
    await nsIp(ns, ...args);
    await nsIp(ns, 'link', 'set', name, 'up');
    await nsIp(ns, 'link', 'set', 'p1', portA ? 'up' : 'down');
    await nsIp(ns, 'link', 'set', 'p2', portB ? 'up' : 'down');
  }

  /** IP, MTU, admin state and 802.1Q sub-interfaces of a routed/host interface. */
  async #applyIface(ns, dev, { ip: addr, mtu, vlans, enabled } = {}) {
    if (mtu) await nsIpTry(ns, 'link', 'set', dev, 'mtu', String(mtu));
    await nsIp(ns, 'link', 'set', dev, enabled === false ? 'down' : 'up');
    await nsIpTry(ns, 'addr', 'flush', 'dev', dev);
    for (const a of cidrList(addr)) await nsIp(ns, 'addr', 'add', a, 'dev', dev);
    for (const v of vlans || []) {
      if (!v.id) continue;
      const sub = `${dev}.${v.id}`.slice(0, 15);
      await nsIp(ns, 'link', 'add', 'link', dev, 'name', sub, 'type', 'vlan', 'id', String(v.id));
      await nsIp(ns, 'link', 'set', sub, 'up');
      for (const a of cidrList(v.ip)) await nsIp(ns, 'addr', 'add', a, 'dev', sub);
    }
  }

  async #applyRoutes(ns, cfg) {
    if (cfg.gw) await nsIpTry(ns, 'route', 'replace', 'default', 'via', cfg.gw);
    for (const r of cfg.routes || []) {
      if (!r.dst || !r.via) continue;
      const dst = r.dst === 'default' ? 'default' : toCidr(r.dst);
      const res = await nsIpTry(ns, 'route', 'replace', dst, 'via', r.via);
      if (!res.ok) log(`route ${r.dst} via ${r.via}: ${res.stderr.trim()}`);
    }
  }

  // ---------- per-port traffic control: speed, link impairment, storm control ----------

  async #applyTc(node, portId) {
    if (!node || !this.running.has(node.id)) return;
    const ns = nsName(node.id);
    const dev = ifName(portId);
    const link = [...this.links.values()].find((l) => (l.a.node === node.id && l.a.port === portId) || (l.b.node === node.id && l.b.port === portId));
    const pc = node.config.ports?.[portId] || node.config.ifaces?.[portId] || {};
    const ne = link?.netem || {};
    const rate = SPEED_MBIT[pc.speed];
    await nsRun(ns, 'tc', ['qdisc', 'del', 'dev', dev, 'root'], { allowFail: true });
    if (ne.delay || ne.loss || ne.jitter || rate) {
      const args = ['qdisc', 'add', 'dev', dev, 'root', 'netem'];
      if (ne.delay || ne.jitter) args.push('delay', `${ne.delay || 0}ms`, ...(ne.jitter ? [`${ne.jitter}ms`] : []));
      if (ne.loss) args.push('loss', `${ne.loss}%`);
      if (rate) args.push('rate', `${rate}mbit`);
      if (rate && !ne.delay) args.push('limit', '1000');
      await nsRun(ns, 'tc', args, { allowFail: true });
    }
    if (pc.stormBcastPps) {
      await nsRun(ns, 'tc', ['qdisc', 'replace', 'dev', dev, 'clsact'], { allowFail: true });
      await nsRun(ns, 'tc', ['filter', 'add', 'dev', dev, 'ingress', 'pref', '5', 'protocol', 'all', 'flower',
        'dst_mac', 'ff:ff:ff:ff:ff:ff', 'action', 'police', 'pkts_rate', String(pc.stormBcastPps),
        'pkts_burst', String(Math.max(10, pc.stormBcastPps)), 'conform-exceed', 'drop'], { allowFail: true });
    }
  }

  // ---------- helper processes ----------

  #addProc(id, child) {
    const list = this.procs.get(id) || [];
    list.push(child);
    this.procs.set(id, list);
    child.on('exit', () => {
      const l = this.procs.get(id);
      if (l) this.procs.set(id, l.filter((c) => c !== child));
    });
  }

  #stopProcs(id) {
    for (const p of this.procs.get(id) || []) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
    this.procs.delete(id);
  }

  async #startPrpRedbox(node, ns) {
    const cfg = node.config;
    for (const [dev, on] of [['p1', cfg.lre.portA], ['p2', cfg.lre.portB], ['il0', true]]) {
      await nsIp(ns, 'link', 'set', dev, 'promisc', 'on');
      await nsRun(ns, 'ethtool', ['-K', dev, 'rxvlan', 'off', 'txvlan', 'off'], { allowFail: true });
      await nsIp(ns, 'link', 'set', dev, on ? 'up' : 'down');
    }
    const child = spawn('ip', ['netns', 'exec', ns, 'python3', '-u', PRP_REDBOX,
      '--a', 'p1', '--b', 'p2', '--interlink', 'il0',
      '--sup', String(cfg.lre.supervision), '--state', stateFile(node.id)], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', (d) => log(`prp-redbox ${node.id}:`, d.toString().trim()));
    this.#addProc(node.id, child);
  }

  async #startMrp(node, bridgeKeys) {
    const m = node.config.mrp;
    if (m.port1 === m.port2 || !bridgeKeys.includes(m.port1) || !bridgeKeys.includes(m.port2)) {
      throw new Error(`MRP ring ports must be two different switch ports (not PRP/HSR ports): ${m.port1}, ${m.port2}`);
    }
    const ns = nsName(node.id);
    const child = spawn('ip', ['netns', 'exec', ns, 'python3', '-u', MRP_DAEMON, '--role', m.role,
      '--p1', ifName(m.port1), '--p2', ifName(m.port2), '--recovery', String(m.recovery || 200),
      '--state', mrpState(node.id)], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', (d) => log(`mrp ${node.id}:`, d.toString().trim()));
    this.#addProc(node.id, child);
  }

  /** Industrial apps (GOOSE/SV/Modbus) and PTP on an end device. */
  async #startApps(node, iface, ptpIfaces = [iface]) {
    const ns = nsName(node.id);
    const apps = node.config.apps || {};
    const enabled = Object.fromEntries(Object.entries(apps).filter(([, v]) => v && v.enabled));
    if (Object.keys(enabled).length) {
      const cfgJson = JSON.stringify({ iface, name: node.name, model: CATALOG[node.type].model, ...enabled });
      const child = spawn('ip', ['netns', 'exec', ns, 'python3', '-u', IED_APP, cfgJson, appState(node.id)],
        { stdio: ['pipe', 'pipe', 'pipe'] });
      child.stderr.on('data', (d) => log(`app ${node.id}:`, d.toString().trim()));
      child.stdin.on('error', () => {});
      this.#addProc(node.id, child);
      this.appProcs.set(node.id, child);
      child.on('exit', () => { if (this.appProcs.get(node.id) === child) this.appProcs.delete(node.id); });
    }
    const p = node.config.ptp;
    if (p?.enabled) {
      const lines = ['[global]', 'free_running 1', 'logging_level 6', `domainNumber ${p.domain || 0}`,
        `priority1 ${p.role === 'gm' ? 10 : p.priority1 ?? 128}`, `priority2 128`,
        `clockClass ${p.role === 'gm' ? 6 : 248}`, `slaveOnly ${p.role === 'slave' ? 1 : 0}`,
        `delay_mechanism ${p.delay === 'P2P' ? 'P2P' : 'E2E'}`, 'network_transport L2', 'time_stamping software',
        'logAnnounceInterval 0', 'logSyncInterval 0', 'summary_interval 0'];
      // AppArmor lets ptp4l read /run/timemaster/ptp4l.*.conf and use /run/ptp4l: give each
      // instance a private /run (own mount namespace) so instances don't collide.
      const script = 'mount -t tmpfs tmpfs /run && mkdir -p /run/timemaster && printf "%s" "$PTPCONF" > /run/timemaster/ptp4l.netsim.conf && ' +
        `exec ptp4l -f /run/timemaster/ptp4l.netsim.conf ${ptpIfaces.map((i) => `-i ${i}`).join(' ')} -m -q`;
      const child = spawn('ip', ['netns', 'exec', ns, 'unshare', '--mount', '--propagation', 'private', 'sh', '-c', script],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PTPCONF: lines.join('\n') + '\n' } });
      const st = { role: p.role, state: 'INITIALIZING', offset: null, delay: null, gm: null, log: [] };
      this.ptp.set(node.id, st);
      const onLine = (line) => {
        st.log.push(line); st.log = st.log.slice(-30);
        let m = line.match(/port \d+(?: \([^)]*\))?: (\S+) to (\S+) on/);
        if (m) st.state = m[2];
        m = line.match(/master offset\s+(-?\d+) s(\d) freq\s+([+-]?\d+) path delay\s+(-?\d+)/);
        if (m) { st.offset = Number(m[1]); st.servo = `s${m[2]}`; st.delay = Number(m[4]); }
        m = line.match(/selected best master clock (\S+)/) || line.match(/new foreign master (\S+)/);
        if (m) st.gm = m[1];
        if (/assuming the grand master role/.test(line)) { st.gm = 'self'; st.state = 'GRAND_MASTER'; }
      };
      let buf = '';
      const feed = (d) => { buf += d.toString(); const parts = buf.split('\n'); buf = parts.pop(); parts.forEach(onLine); };
      child.stdout.on('data', feed); child.stderr.on('data', feed);
      this.#addProc(node.id, child);
    } else this.ptp.delete(node.id);
  }

  appCommand(nodeId, cmd) {
    const c = this.appProcs.get(nodeId);
    if (!c) throw new Error('no application running on this device (enable GOOSE/SV publisher first)');
    c.stdin.write(JSON.stringify(cmd) + '\n');
  }

  /** One isolated lldpd per device (own mount namespace so /run is private). */
  async #startLldp(node, ifaces) {
    if (!ifaces.length) return;
    const ns = nsName(node.id);
    const sock = lldpSock(node.id);
    const cat = CATALOG[node.type];
    const descr = `${cat.model} (NetworkSim)`;
    const script = `mount -t tmpfs tmpfs /run && mkdir -p /run/lldpd && exec lldpd -d -k -u ${sock} -S '${descr.replace(/'/g, '')}' -I ${ifaces.join(',')}`;
    const child = spawn('ip', ['netns', 'exec', ns, 'unshare', '--mount', '--propagation', 'private', 'sh', '-c', script],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('error', () => {});
    this.#addProc(node.id, child);
    const hostname = (node.name || node.id).replace(/[^A-Za-z0-9_.-]/g, '-');
    setTimeout(async () => {
      await nsRun(ns, 'lldpcli', ['-u', sock, 'configure', 'system', 'hostname', hostname], { allowFail: true });
      await nsRun(ns, 'lldpcli', ['-u', sock, 'configure', 'lldp', 'tx-interval', '5'], { allowFail: true });
      await nsRun(ns, 'lldpcli', ['-u', sock, 'update'], { allowFail: true });
    }, 1500);
  }

  async #restartLldp(node) {
    if (!node.config.lldp) return;
    await this.#reconfigureNode(node);
  }

  // ---------- links ----------

  #vethNames(link) { return [`${VETH}${link.id}a`, `${VETH}${link.id}b`]; }

  async #attachEnd(nodeId, port, tmpName) {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`no node ${nodeId}`);
    if (!this.ports(node).some((p) => p.id === port)) throw new Error(`node ${node.name} has no port ${port}`);
    const ns = nsName(nodeId);
    await ip('link', 'set', tmpName, 'netns', ns);
    await nsIpTry(ns, 'link', 'del', ifName(port));
    await nsIp(ns, 'link', 'set', tmpName, 'name', ifName(port));
    // Compute checksums in software: frames that pass through a userspace LRE (PRP RedBox) are
    // read from raw sockets and re-sent, so a "partial" (offloaded) checksum would arrive broken.
    await nsRun(ns, 'ethtool', ['-K', ifName(port), 'tx', 'off'], { allowFail: true });
  }

  async #buildLink(link) {
    for (const end of [link.a, link.b]) {
      const busy = [...this.links.values()].some((l) => l !== link &&
        ((l.a.node === end.node && l.a.port === end.port) || (l.b.node === end.node && l.b.port === end.port)));
      if (busy) throw new Error(`port ${end.node}:${end.port} already connected`);
    }
    const [va, vb] = this.#vethNames(link);
    await ipTry('link', 'del', va);
    await ip('link', 'add', va, 'type', 'veth', 'peer', 'name', vb);
    await this.#attachEnd(link.a.node, link.a.port, va);
    await this.#attachEnd(link.b.node, link.b.port, vb);
    for (const nid of new Set([link.a.node, link.b.node])) await this.#reconfigureNode(this.nodes.get(nid));
    await this.#setLinkUp(link, link.up !== false);
    log(`link ${link.id} ${link.a.node}:${link.a.port} <-> ${link.b.node}:${link.b.port}`);
  }

  async #destroyLink(link) {
    for (const end of [link.a, link.b]) {
      if (!this.running.has(end.node)) continue;
      const ns = nsName(end.node);
      await nsIpTry(ns, 'link', 'del', ifName(end.port));
    }
    this.links.delete(link.id);
    for (const end of [link.a, link.b]) {
      if (!this.running.has(end.node)) continue;
      await this.#ensurePlaceholder(nsName(end.node), end.port);
      await this.#reconfigureNode(this.nodes.get(end.node)).catch((e) => log(`reconfigure ${end.node}: ${e.message}`));
    }
    log(`link ${link.id} removed`);
  }

  async #setLinkUp(link, up) {
    link.up = up;
    for (const end of [link.a, link.b]) {
      const ns = nsName(end.node);
      const node = this.nodes.get(end.node);
      let state = up ? 'up' : 'down';
      const pc = node?.config?.ports?.[end.port] || node?.config?.ifaces?.[end.port];
      if (up && pc?.enabled === false) state = 'down';
      await nsIpTry(ns, 'link', 'set', ifName(end.port), state);
    }
  }

  // ---------- inspection ----------

  captureTarget(linkId, side = 'a') {
    const l = this.links.get(linkId);
    if (!l) throw new Error(`no link ${linkId}`);
    const end = side === 'b' ? l.b : l.a;
    return { ns: nsName(end.node), dev: ifName(end.port) };
  }

  nsOf(nodeId) {
    if (!this.nodes.has(nodeId)) throw new Error(`no node ${nodeId}`);
    return nsName(nodeId);
  }

  lreOf(nodeId) { return lreName(nodeId); }

  /** Counters + STP port states of every running node, for live animation. */
  async stats() {
    const out = { t: Date.now(), nodes: {} };
    await Promise.all([...this.running].map(async (id) => {
      const node = this.nodes.get(id);
      if (!node) return;
      const ns = nsName(id);
      const links = await nsIpJson(ns, 'link', 'show');
      let brl = [];
      if (CATALOG[node.type].role === 'switch' && (node.config.stp?.enabled || node.config.mrp?.enabled)) {
        const r = await nsBridgeTry(ns, '-j', 'link', 'show');
        try { brl = JSON.parse(r.stdout || '[]'); } catch { /* */ }
      }
      const ports = {};
      for (const p of this.ports(node)) {
        const l = links.find((x) => x.ifname === p.id);
        if (!l) continue;
        ports[p.id] = {
          oper: l.operstate === 'UP' || (l.flags || []).includes('LOWER_UP') ? 'up' : 'down',
          admin: (l.flags || []).includes('UP'),
          rxp: l.stats64?.rx?.packets ?? 0, txp: l.stats64?.tx?.packets ?? 0,
          rxb: l.stats64?.rx?.bytes ?? 0, txb: l.stats64?.tx?.bytes ?? 0,
          stp: brl.find((b) => b.ifname === p.id)?.state,
        };
      }
      out.nodes[id] = ports;
    }));
    return out;
  }
}
