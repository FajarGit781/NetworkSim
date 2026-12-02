// The running lab: nodes are network namespaces, links are veth pairs.
// The GUI sends the desired topology; the lab reconciles toward it.
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CATALOG, defaultSwitchConfig } from './catalog.js';
import {
  log, ip, ipTry, nsIp, nsIpTry, nsBridge, nsBridgeTry, nsRun, nsIpJson, run,
} from './sh.js';

const NS_PREFIX = 'nsim_';
const nsName = (id) => `${NS_PREFIX}${id}`;
const lreName = (id) => `lre_${id}`.slice(0, 15);
const ifName = (portId) => portId;
const PRP_REDBOX = fileURLToPath(new URL('../lre/prp_redbox.py', import.meta.url));
export const stateFile = (id) => `/run/netsim/redbox_${id}.json`;          // inside a namespace ports are just p1..pN

const sanitizeId = (id) => {
  if (!/^[a-zA-Z0-9]{1,8}$/.test(id)) throw new Error(`invalid id "${id}" (1-8 alphanumerics)`);
  return id;
};

export class Lab extends EventEmitter {
  constructor() {
    super();
    this.nodes = new Map();   // id -> { id, type, name, config, x, y }
    this.links = new Map();   // id -> { id, a:{node,port}, b:{node,port}, up, netem }
    this.running = new Set(); // node ids that have been built
    this.procs = new Map();   // node id -> userspace LRE process (PRP RedBox)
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

  // ---------- topology reconciliation ----------

  /** Replace the whole desired topology; build/destroy only what changed. */
  sync(topo) {
    return this.serial(async () => {
      const wantNodes = new Map((topo.nodes || []).map((n) => [sanitizeId(n.id), n]));
      const wantLinks = new Map((topo.links || []).map((l) => [sanitizeId(l.id), l]));

      // links removed or changed endpoints
      for (const [id, l] of this.links) {
        const w = wantLinks.get(id);
        if (!w || w.a.node !== l.a.node || w.a.port !== l.a.port || w.b.node !== l.b.node || w.b.port !== l.b.port) {
          await this.#destroyLink(l);
          this.links.delete(id);
        }
      }
      // nodes removed or type changed
      for (const [id, n] of this.nodes) {
        const w = wantNodes.get(id);
        if (!w || w.type !== n.type) {
          await this.#destroyNode(n);
          this.nodes.delete(id);
        }
      }
      // add / update nodes
      for (const [id, w] of wantNodes) {
        if (!CATALOG[w.type]) throw new Error(`unknown device type ${w.type}`);
        const cur = this.nodes.get(id);
        if (!cur) {
          const node = { ...w, config: this.#withDefaults(w.type, w.config) };
          this.nodes.set(id, node);
          await this.#buildNode(node);
        } else {
          const cfg = this.#withDefaults(w.type, w.config);
          const changed = JSON.stringify(cfg) !== JSON.stringify(cur.config);
          Object.assign(cur, { name: w.name, x: w.x, y: w.y });
          if (changed) {
            cur.config = cfg;
            await this.#reconfigureNode(cur);
          }
        }
      }
      // add links / update state
      for (const [id, w] of wantLinks) {
        const cur = this.links.get(id);
        if (!cur) {
          const link = { up: true, netem: null, ...w };
          this.links.set(id, link);
          await this.#buildLink(link);
        } else {
          if (w.up !== undefined && w.up !== cur.up) await this.#setLinkUp(cur, w.up);
          if (JSON.stringify(w.netem ?? null) !== JSON.stringify(cur.netem ?? null)) {
            cur.netem = w.netem ?? null;
            await this.#applyNetem(cur);
          }
        }
      }
      this.emit('changed');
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

  /** Change a node's config (used by the device CLI). */
  updateConfig(id, mutate) {
    return this.serial(async () => {
      const n = this.nodes.get(id);
      if (!n) throw new Error(`no node ${id}`);
      const next = structuredClone(n.config);
      mutate(next);
      n.config = this.#withDefaults(n.type, next);
      await this.#reconfigureNode(n);
      this.emit('changed');
      return n.config;
    });
  }

  async destroyAll() {
    return this.serial(async () => {
      const r = await run('ip', ['netns', 'list'], { allowFail: true });
      for (const line of r.stdout.split('\n')) {
        const ns = line.split(' ')[0];
        if (ns.startsWith(NS_PREFIX)) await run('ip', ['netns', 'del', ns], { allowFail: true });
      }
      const links = await run('ip', ['-o', 'link', 'show'], { allowFail: true });
      for (const m of links.stdout.matchAll(/^\d+: (vx[a-zA-Z0-9]+)[@:]/gm)) await ipTry('link', 'del', m[1]);
      for (const id of [...this.procs.keys()]) this.#stopProc(id);
      this.nodes.clear(); this.links.clear(); this.running.clear();
      this.emit('changed');
    });
  }

  // ---------- nodes ----------

  #withDefaults(type, cfg = {}) {
    const c = CATALOG[type];
    if (c.role === 'switch') {
      const d = defaultSwitchConfig(type);
      return { ...d, ...cfg, lre: { ...d.lre, ...(cfg.lre || {}) }, ports: { ...(cfg.ports || {}) } };
    }
    return { ...c.defaults, ...cfg };
  }

  async #buildNode(node) {
    const ns = nsName(node.id);
    await run('ip', ['netns', 'del', ns], { allowFail: true });
    await ip('netns', 'add', ns);
    await nsIp(ns, 'link', 'set', 'lo', 'up');
    // Placeholder ports: a dummy interface per port until a link is attached,
    // so LRE/bridge membership exists even for unconnected ports.
    for (const p of CATALOG[node.type].ports) await this.#ensurePlaceholder(ns, p.id);
    this.running.add(node.id);
    await this.#applyNodeConfig(node);
    log(`node ${node.id} (${node.type}) up`);
  }

  async #destroyNode(node) {
    for (const l of this.links.values()) {
      if (l.a.node === node.id || l.b.node === node.id) await this.#destroyLink(l);
    }
    this.#stopProc(node.id);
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

  /** Tear down the node's L2/L3 personality (LRE, bridge, IPs), keeping ports. */
  async #resetNode(node) {
    const ns = nsName(node.id);
    this.#stopProc(node.id);
    await nsIpTry(ns, 'link', 'del', lreName(node.id));
    await nsIpTry(ns, 'link', 'del', 'br0');
    await nsIpTry(ns, 'link', 'del', 'il0');   // deletes il0/ilbr pair
    for (const p of CATALOG[node.type].ports) {
      await nsIpTry(ns, 'link', 'set', ifName(p.id), 'nomaster');
      await nsIpTry(ns, 'addr', 'flush', 'dev', ifName(p.id));
    }
  }

  async #reconfigureNode(node) {
    if (!this.running.has(node.id)) return;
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

    if (cat.role === 'host') {
      await this.#applyIp(ns, ifName('p1'), cfg);
      return;
    }

    if (cat.role === 'danp' || cat.role === 'danh') {
      const lre = lreName(node.id);
      await this.#createLre(ns, lre, cat.role === 'danp' ? 'prp' : 'hsr', {
        supervision: cfg.supervision ?? 0, hsrVersion: cfg.hsrVersion ?? 1,
      });
      await this.#applyIp(ns, lre, cfg);
      return;
    }

    // ----- switch role -----
    await nsIp(ns, 'link', 'add', 'br0', 'type', 'bridge', 'vlan_filtering', '1', 'stp_state', '0');
    // Linux bridges filter link-local groups (01:80:C2:..) – keep defaults; supervision
    // frames (01:15:4E:00:01:xx) are ordinary multicast and pass through.
    const bridgePorts = [];
    const lrePorts = new Set(cfg.mode !== 'switch' ? cat.lrePorts : []);

    if (cfg.mode === 'prp-redbox' || cfg.mode === 'hsr-redbox') {
      const lre = lreName(node.id);
      // interlink: veth pair il0 (LRE side) <-> ilbr (bridge side)
      await nsIp(ns, 'link', 'add', 'il0', 'type', 'veth', 'peer', 'name', 'ilbr');
      await nsIp(ns, 'link', 'set', 'il0', 'up');
      if (cfg.mode === 'hsr-redbox') {
        await this.#createLre(ns, lre, 'hsr', {
          supervision: cfg.lre.supervision, hsrVersion: cfg.lre.hsrVersion, interlink: 'il0',
          portA: cfg.lre.portA, portB: cfg.lre.portB,
        });
      } else {
        // Linux has no PRP interlink: run the userspace PRP RedBox LRE.
        await this.#startPrpRedbox(node, ns);
      }
      bridgePorts.push({ dev: 'ilbr', key: 'lre' });
    }
    for (const p of cat.ports) if (!lrePorts.has(p.id)) bridgePorts.push({ dev: ifName(p.id), key: p.id });

    for (const bp of bridgePorts) {
      await nsIp(ns, 'link', 'set', bp.dev, 'master', 'br0');
      const pc = cfg.ports[bp.key] || {};
      await nsIp(ns, 'link', 'set', bp.dev, pc.enabled === false ? 'down' : 'up');
      await this.#applyPortVlans(ns, bp.dev, pc, cfg);
    }
    await nsIp(ns, 'link', 'set', 'br0', 'up');

    // management interface on mgmt VLAN
    const mv = cfg.mgmtVlan || 1;
    await nsBridgeTry(ns, 'vlan', 'del', 'dev', 'br0', 'vid', '1', 'self');
    await nsBridge(ns, 'vlan', 'add', 'dev', 'br0', 'vid', String(mv), 'pvid', 'untagged', 'self');
    await this.#applyIp(ns, 'br0', cfg);
  }

  async #applyPortVlans(ns, dev, pc, cfg) {
    const known = new Set(cfg.vlans.map((v) => v.id));
    const pvid = pc.pvid ?? 1;
    const tagged = (pc.tagged || []).filter((v) => known.has(v) && v !== pvid);
    const untagged = (pc.untagged ?? [pvid]).filter((v) => known.has(v));
    await nsBridgeTry(ns, 'vlan', 'del', 'dev', dev, 'vid', '1');
    if (known.has(pvid)) await nsBridge(ns, 'vlan', 'add', 'dev', dev, 'vid', String(pvid), 'pvid', 'untagged');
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

  async #applyIp(ns, dev, cfg) {
    await nsIp(ns, 'link', 'set', dev, 'up');
    await nsIpTry(ns, 'addr', 'flush', 'dev', dev);
    if (cfg.ip) await nsIp(ns, 'addr', 'add', cfg.ip, 'dev', dev);
    if (cfg.ip && cfg.gw) await nsIpTry(ns, 'route', 'replace', 'default', 'via', cfg.gw);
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
    child.on('exit', (code) => { if (this.procs.get(node.id) === child) this.procs.delete(node.id); if (code) log(`prp-redbox ${node.id} exited ${code}`); });
    this.procs.set(node.id, child);
  }

  #stopProc(id) {
    const p = this.procs.get(id);
    if (p) { this.procs.delete(id); p.kill('SIGKILL'); }
  }

  // ---------- links ----------

  #vethNames(link) { return [`vx${link.id}a`, `vx${link.id}b`]; }

  /** Swap a placeholder dummy port for a real veth end, preserving its role (bridge / LRE slave). */
  async #attachEnd(nodeId, port, tmpName) {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`no node ${nodeId}`);
    if (!CATALOG[node.type].ports.some((p) => p.id === port)) throw new Error(`node ${nodeId} has no port ${port}`);
    const ns = nsName(nodeId);
    await ip('link', 'set', tmpName, 'netns', ns);
    await nsIpTry(ns, 'link', 'del', ifName(port));
    await nsIp(ns, 'link', 'set', tmpName, 'name', ifName(port));
  }

  async #buildLink(link) {
    for (const end of [link.a, link.b]) {
      const busy = [...this.links.values()].some((l) => l !== link &&
        ((l.a.node === end.node && l.a.port === end.port) || (l.b.node === end.node && l.b.port === end.port)));
      if (busy) throw new Error(`port ${end.node}:${end.port} already connected`);
    }
    const [va, vb] = this.#vethNames(link);
    await ip('link', 'add', va, 'type', 'veth', 'peer', 'name', vb);
    await this.#attachEnd(link.a.node, link.a.port, va);
    await this.#attachEnd(link.b.node, link.b.port, vb);
    // Ports changed identity: re-apply both nodes so bridge/LRE membership is restored.
    for (const nid of new Set([link.a.node, link.b.node])) await this.#reconfigureNode(this.nodes.get(nid));
    await this.#setLinkUp(link, link.up !== false);
    if (link.netem) await this.#applyNetem(link);
    log(`link ${link.id} ${link.a.node}:${link.a.port} <-> ${link.b.node}:${link.b.port}`);
  }

  async #destroyLink(link) {
    for (const end of [link.a, link.b]) {
      if (!this.running.has(end.node)) continue;
      const ns = nsName(end.node);
      await nsIpTry(ns, 'link', 'del', ifName(end.port));
      await this.#ensurePlaceholder(ns, end.port);
      await this.#reconfigureNode(this.nodes.get(end.node));
    }
    log(`link ${link.id} removed`);
  }

  async #setLinkUp(link, up) {
    link.up = up;
    // "Cable" state is modelled as carrier on both ends.
    for (const end of [link.a, link.b]) {
      const ns = nsName(end.node);
      const node = this.nodes.get(end.node);
      let state = up ? 'up' : 'down';
      // respect admin-down of LRE ports / switch ports
      if (up && node?.config?.ports?.[end.port]?.enabled === false) state = 'down';
      await nsIpTry(ns, 'link', 'set', ifName(end.port), 'carrier', up ? 'on' : 'off');
      await nsIpTry(ns, 'link', 'set', ifName(end.port), state);
    }
  }

  async #applyNetem(link) {
    for (const end of [link.a, link.b]) {
      const ns = nsName(end.node);
      await nsRun(ns, 'tc', ['qdisc', 'del', 'dev', ifName(end.port), 'root'], { allowFail: true });
      const n = link.netem;
      if (!n || (!n.delay && !n.loss)) continue;
      const args = ['qdisc', 'add', 'dev', ifName(end.port), 'root', 'netem'];
      if (n.delay) args.push('delay', `${n.delay}ms`);
      if (n.loss) args.push('loss', `${n.loss}%`);
      await nsRun(ns, 'tc', args);
    }
  }

  // ---------- inspection ----------

  /** Where to capture for a link end: namespace + interface. */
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

  async interfaces(nodeId) {
    return nsIpJson(this.nsOf(nodeId), 'link', 'show');
  }
}
