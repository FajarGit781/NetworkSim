// HiOS-style CLI for switch-role devices (Hirschmann-like / Modicon-like profiles).
// Commands mutate the node config through the Lab, which applies them to Linux.
// VLAN / network syntax follows the HiOS CLI reference; PRP/HSR syntax is modelled
// on the HiOS GUI parameters (exact vendor CLI keywords may differ).
import { CATALOG } from '../catalog.js';
import { nsRun, nsBridgeTry, nsIpJson } from '../sh.js';
import { readLreTables } from '../lre.js';

const MODES = {
  user: (p) => `(${p}) >`,
  priv: (p) => `(${p}) #`,
  config: (p) => `(${p}) (Config)#`,
  iface: (p, ctx) => `(${p}) (Interface ${ctx.portLabel})#`,
  vlandb: (p) => `(${p}) (Vlan)#`,
};

const HELP = {
  user: ['enable', 'show ...', 'ping <ip>', 'logout'],
  priv: ['configure', 'vlan database', 'network parms <ip> <mask> [<gw>]', 'network management vlan <id>',
    'show vlan brief | show vlan id <id> | show vlan port [<port>]', 'show port all', 'show mac-addr-table',
    'show prp | show hsr | show redundancy', 'show running-config', 'show interface counters',
    'ping <ip>', 'save profile', 'clear config', 'exit'],
  config: ['interface <1/n | lre>', 'redundancy mode <switch|prp-redbox|hsr-redbox>',
    'prp operation <enable|disable>', 'hsr operation <enable|disable>',
    'hsr mode <modeh|modeu>', 'hsr switching-node-type <hsrredboxsan|hsrredboxprpa|hsrredboxprpb>',
    'prp|hsr supervision address <0-255>', 'prp|hsr port <a|b> <enable|disable>', 'exit', 'end'],
  iface: ['vlan participation <include|exclude> <id>', 'vlan tagging <id>', 'no vlan tagging <id>',
    'vlan pvid <id>', 'shutdown', 'no shutdown', 'exit', 'end'],
  vlandb: ['vlan add <id>', 'vlan delete <id>', 'name <id> <name>', 'exit', 'end'],
};

const mask2len = (m) => m.split('.').reduce((n, o) => n + (Number(o) >>> 0).toString(2).replace(/0/g, '').length, 0);
const len2mask = (l) => [0, 1, 2, 3].map((i) => (0xffffffff << (32 - l)) >>> (24 - i * 8) & 255).join('.');

export class HiosCli {
  constructor({ lab, nodeId, write }) {
    this.lab = lab;
    this.nodeId = nodeId;
    this.write = write;           // (string) => void
    this.mode = 'user';
    this.ctx = {};
    this.line = '';
    this.history = [];
    this.hIdx = 0;
    this.busy = false;
    const node = lab.nodes.get(nodeId);
    this.cat = CATALOG[node.type];
    this.hostname = this.cat.prompt || 'SW';
  }

  get node() { return this.lab.nodes.get(this.nodeId); }
  prompt() { return MODES[this.mode](this.hostname, this.ctx) + ' '; }
  out(s = '') { this.write(s.replace(/\n/g, '\r\n') + '\r\n'); }

  start() {
    this.out(`\r\n${this.cat.label} — NetworkSim HiOS-style CLI`);
    this.out(`Type 'enable' then '?' for commands.\n`);
    this.write(this.prompt());
  }

  /** Raw keystrokes from xterm.js */
  async onData(data) {
    if (this.busy) return;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (data.startsWith('\x1b[A', i) || data.startsWith('\x1b[B', i)) {
        const up = data[i + 2] === 'A';
        if (this.history.length) {
          this.hIdx = Math.max(0, Math.min(this.history.length, this.hIdx + (up ? -1 : 1)));
          const h = this.history[this.hIdx] ?? '';
          this.write('\r\x1b[K' + this.prompt() + h);
          this.line = h;
        }
        i += 2; continue;
      }
      if (ch === '\x1b') { i += 2; continue; }               // ignore other escapes
      if (ch === '\r' || ch === '\n') {
        this.write('\r\n');
        const cmd = this.line.trim();
        this.line = '';
        if (cmd) { this.history.push(cmd); this.hIdx = this.history.length; }
        this.busy = true;
        try { await this.exec(cmd); } catch (e) { this.out(`Error: ${e.message}`); }
        this.busy = false;
        this.write(this.prompt());
      } else if (ch === '\x7f' || ch === '\b') {
        if (this.line.length) { this.line = this.line.slice(0, -1); this.write('\b \b'); }
      } else if (ch === '\x03') {
        this.line = ''; this.write('^C\r\n' + this.prompt());
      } else if (ch === '?') {
        this.write('?\r\n');
        this.out((HELP[this.mode] || []).map((h) => '  ' + h).join('\n'));
        this.write(this.prompt() + this.line);
      } else if (ch >= ' ') {
        this.line += ch; this.write(ch);
      }
    }
  }

  portByLabel(label) {
    if (label === 'lre' || label === 'prp/1' || label === 'hsr/1') return { id: 'lre', label };
    const p = this.lab.ports(this.node).find((x) => x.label === label || x.id === label);
    if (!p) throw new Error(`Invalid interface ${label}`);
    return p;
  }

  cfg(mutate) { return this.lab.updateConfig(this.nodeId, mutate); }

  async exec(cmd) {
    if (!cmd) return;
    const a = cmd.split(/\s+/);
    const w = (i) => (a[i] || '').toLowerCase();

    // ---- global commands ----
    if (w(0) === 'exit' || w(0) === 'logout' || w(0) === 'quit') {
      this.mode = { iface: 'config', vlandb: 'priv', config: 'priv', priv: 'user', user: 'user' }[this.mode];
      return;
    }
    if (w(0) === 'end') { if (this.mode !== 'user') this.mode = 'priv'; return; }
    if (w(0) === 'help') { this.out((HELP[this.mode] || []).map((h) => '  ' + h).join('\n')); return; }
    if (w(0) === 'show') return this.show(a.slice(1));
    if (w(0) === 'ping') return this.ping(a[1]);

    switch (this.mode) {
      case 'user':
        if (w(0) === 'enable') { this.mode = 'priv'; return; }
        break;
      case 'priv':
        if (w(0) === 'configure') { this.mode = 'config'; return; }
        if (w(0) === 'vlan' && w(1) === 'database') { this.mode = 'vlandb'; return; }
        if (w(0) === 'network' && w(1) === 'parms') {
          const [ipA, mask, gw] = [a[2], a[3], a[4]];
          if (!ipA || !mask) throw new Error('Usage: network parms <ip> <netmask> [<gateway>]');
          await this.cfg((c) => { c.ip = `${ipA}/${mask.includes('.') ? mask2len(mask) : mask}`; c.gw = gw || ''; });
          return;
        }
        if (w(0) === 'network' && w(1) === 'management' && w(2) === 'vlan') {
          const v = Number(a[3]);
          await this.cfg((c) => { c.mgmtVlan = v; });
          return;
        }
        if (w(0) === 'save' || (w(0) === 'copy' && w(1) === 'config')) {
          this.out('Configuration saved (stored in the NetworkSim project).');
          this.lab.emit('changed');
          return;
        }
        if (w(0) === 'clear' && w(1) === 'config') {
          await this.cfg((c) => { Object.keys(c).forEach((k) => delete c[k]); });
          this.out('Configuration reset to defaults.');
          return;
        }
        break;
      case 'config':
        if (w(0) === 'interface') {
          const p = this.portByLabel(a[1]);
          this.ctx = { portId: p.id, portLabel: p.label };
          this.mode = 'iface';
          return;
        }
        if (w(0) === 'redundancy' && w(1) === 'mode') return this.setMode(w(2));
        if ((w(0) === 'prp' || w(0) === 'hsr') && w(1) === 'operation') {
          return this.setMode(w(2) === 'enable' ? `${w(0)}-redbox` : 'switch');
        }
        if (w(0) === 'hsr' && w(1) === 'mode') {
          if (!['modeh', 'modeu'].includes(w(2))) throw new Error('hsr mode <modeh|modeu>');
          await this.cfg((c) => { c.lre.hsrMode = w(2); });
          if (w(2) === 'modeu') this.out('Note: modeu is stored but the Linux LRE always forwards like modeh.');
          return;
        }
        if (w(0) === 'hsr' && w(1) === 'switching-node-type') {
          if (!['hsrredboxsan', 'hsrredboxprpa', 'hsrredboxprpb'].includes(w(2))) throw new Error('invalid node type');
          await this.cfg((c) => { c.lre.nodeType = w(2); });
          if (w(2) !== 'hsrredboxsan') this.out('Note: HSR-PRP coupling is not yet emulated; stored only.');
          return;
        }
        if ((w(0) === 'prp' || w(0) === 'hsr') && w(1) === 'supervision' && w(2) === 'address') {
          const v = Number(a[3]);
          if (!(v >= 0 && v <= 255)) throw new Error('0..255');
          await this.cfg((c) => { c.lre.supervision = v; });
          return;
        }
        if ((w(0) === 'prp' || w(0) === 'hsr') && w(1) === 'port' && ['a', 'b'].includes(w(2))) {
          const on = w(3) !== 'disable';
          await this.cfg((c) => { c.lre[w(2) === 'a' ? 'portA' : 'portB'] = on; });
          return;
        }
        break;
      case 'iface': {
        const pid = this.ctx.portId;
        const upd = (fn) => this.cfg((c) => { c.ports[pid] = c.ports[pid] || {}; fn(c.ports[pid], c); });
        const vid = Number(a[a.length - 1]);
        const needVlan = (c) => { if (!c.vlans.some((v) => v.id === vid)) throw new Error(`VLAN ${vid} does not exist`); };
        if (w(0) === 'shutdown') return upd((p) => { p.enabled = false; });
        if (w(0) === 'no' && w(1) === 'shutdown') return upd((p) => { p.enabled = true; });
        if (w(0) === 'vlan' && w(1) === 'pvid') return upd((p, c) => { needVlan(c); p.pvid = vid; p.untagged = [vid]; });
        if (w(0) === 'vlan' && w(1) === 'participation' && w(2) === 'include') {
          return upd((p, c) => { needVlan(c); p.tagged = [...new Set([...(p.tagged || []), vid])]; });
        }
        if (w(0) === 'vlan' && w(1) === 'participation' && w(2) === 'exclude') {
          return upd((p) => { p.tagged = (p.tagged || []).filter((v) => v !== vid); });
        }
        if (w(0) === 'vlan' && w(1) === 'tagging') return upd((p, c) => { needVlan(c); p.tagged = [...new Set([...(p.tagged || []), vid])]; });
        if (w(0) === 'no' && w(1) === 'vlan' && w(2) === 'tagging') return upd((p) => { p.tagged = (p.tagged || []).filter((v) => v !== vid); });
        break;
      }
      case 'vlandb': {
        const vid = Number(a[2] ?? a[1]);
        if (w(0) === 'vlan' && w(1) === 'add') {
          if (!(vid >= 1 && vid <= 4042)) throw new Error('VLAN ID 1..4042');
          return this.cfg((c) => { if (!c.vlans.some((v) => v.id === vid)) c.vlans.push({ id: vid, name: `VLAN${vid}` }); });
        }
        if (w(0) === 'vlan' && w(1) === 'delete') {
          if (vid === 1) throw new Error('Cannot delete the default VLAN');
          return this.cfg((c) => { c.vlans = c.vlans.filter((v) => v.id !== vid); });
        }
        if (w(0) === 'name') {
          const id = Number(a[1]);
          return this.cfg((c) => { const v = c.vlans.find((x) => x.id === id); if (!v) throw new Error('no such VLAN'); v.name = a.slice(2).join(' '); });
        }
        break;
      }
    }
    throw new Error(`Invalid command '${cmd}' in this mode. Type '?' for help.`);
  }

  async setMode(mode) {
    if (!this.cat.modes.includes(mode)) throw new Error(`This device supports: ${this.cat.modes.join(', ')}`);
    await this.cfg((c) => { c.mode = mode; });
    this.out(mode === 'switch' ? 'Redundancy function disabled.' :
      `${mode.startsWith('prp') ? 'PRP' : 'HSR'} enabled: ports 1/1 + 1/2 are now ${mode.startsWith('prp') ? 'prp/1' : 'hsr/1'}.`);
  }

  async show(args) {
    const w = (i) => (args[i] || '').toLowerCase();
    const c = this.node.config;
    const ns = this.lab.nsOf(this.nodeId);
    const pad = (s, n) => String(s).padEnd(n);

    if (w(0) === 'vlan' && (w(1) === 'brief' || !w(1))) {
      this.out(`Max. VLAN ID.................... 4042\nMax. supported VLANs............ 512\nNumber of currently configured VLANs: ${c.vlans.length}\n`);
      this.out('VLAN ID  VLAN Name                        VLAN Type');
      this.out('-------  -------------------------------  ---------');
      for (const v of c.vlans) this.out(`${pad(v.id, 9)}${pad(v.name, 33)}${v.id === 1 ? 'Default' : 'Static'}`);
      return;
    }
    if (w(0) === 'vlan' && w(1) === 'id') {
      const vid = Number(args[2]);
      const v = c.vlans.find((x) => x.id === vid);
      if (!v) throw new Error('VLAN does not exist');
      this.out(`VLAN ID: ${vid}   VLAN Name: ${v.name}\n`);
      this.out('Interface  Current   Configured  Tagging');
      for (const p of this.bridgePortList()) {
        const pc = c.ports[p.id] || {};
        const pvid = pc.pvid ?? 1;
        const tagged = (pc.tagged || []).includes(vid);
        const member = pvid === vid || tagged;
        this.out(`${pad(p.label, 11)}${pad(member ? 'Include' : 'Exclude', 10)}${pad(member ? 'Include' : 'Autodetect', 12)}${tagged ? 'Tagged' : 'Untagged'}`);
      }
      return;
    }
    if (w(0) === 'vlan' && w(1) === 'port') {
      this.out('Interface  Port VLAN ID  Acceptable Frame Types  Ingress Filtering  Tagged');
      for (const p of this.bridgePortList()) {
        const pc = c.ports[p.id] || {};
        this.out(`${pad(p.label, 11)}${pad(pc.pvid ?? 1, 14)}${pad('admitAll', 24)}${pad('enable', 19)}${(pc.tagged || []).join(',') || '-'}`);
      }
      return;
    }
    if (w(0) === 'port' || (w(0) === 'interface' && w(1) !== 'counters')) {
      const links = await nsIpJson(ns, 'link', 'show');
      this.out('Interface  Name    Admin  Link   Role');
      for (const p of this.lab.ports(this.node)) {
        const l = links.find((x) => x.ifname === p.id);
        const admin = (c.ports[p.id]?.enabled === false) ? 'Down' : 'Up';
        const up = l && l.operstate === 'UP' ? 'Up' : 'Down';
        const role = c.mode !== 'switch' && this.cat.lrePorts?.includes(p.id) ? (p.id === 'p1' ? 'LRE port A' : 'LRE port B') : 'bridge';
        this.out(`${pad(p.label, 11)}${pad(p.id, 8)}${pad(admin, 7)}${pad(up, 7)}${role}`);
      }
      return;
    }
    if (w(0) === 'interface' && w(1) === 'counters') {
      const links = await nsIpJson(ns, 'link', 'show');
      this.out('Interface  RxPkts      TxPkts      RxErr  TxErr  RxDrop');
      for (const p of this.lab.ports(this.node)) {
        const s = links.find((x) => x.ifname === p.id)?.stats64;
        if (!s) continue;
        this.out(`${pad(p.label, 11)}${pad(s.rx.packets, 12)}${pad(s.tx.packets, 12)}${pad(s.rx.errors, 7)}${pad(s.tx.errors, 7)}${s.rx.dropped}`);
      }
      return;
    }
    if (w(0) === 'mac-addr-table' || (w(0) === 'mac' && w(1) === 'address-table')) {
      const r = await nsBridgeTry(ns, '-j', 'fdb', 'show', 'br', 'br0');
      let rows = [];
      try { rows = JSON.parse(r.stdout || '[]'); } catch { /* ignore */ }
      this.out('MAC Address        VLAN  Interface  Status');
      for (const e of rows) {
        if (e.flags?.includes?.('self') && !e.master) continue;
        const port = e.ifname === 'ilbr' ? (c.mode === 'prp-redbox' ? 'prp/1' : 'hsr/1') :
          (this.lab.ports(this.node).find((p) => p.id === e.ifname)?.label ?? e.ifname);
        this.out(`${pad(e.mac, 19)}${pad(e.vlan ?? '-', 6)}${pad(port, 11)}${e.state === 'permanent' ? 'permanent' : 'learned'}`);
      }
      return;
    }
    if (w(0) === 'prp' || w(0) === 'hsr' || w(0) === 'redundancy') {
      const isRb = c.mode !== 'switch';
      this.out(`Operation ...................... ${isRb ? 'enabled' : 'disabled'}`);
      this.out(`Mode ........................... ${c.mode}`);
      if (!isRb) return;
      this.out(`Port A (1/1) admin state ....... ${c.lre.portA ? 'on' : 'off'}`);
      this.out(`Port B (1/2) admin state ....... ${c.lre.portB ? 'on' : 'off'}`);
      this.out(`Supervision address ............ 01:15:4E:00:01:${c.lre.supervision.toString(16).padStart(2, '0').toUpperCase()}`);
      if (c.mode === 'hsr-redbox') {
        this.out(`HSR mode ....................... ${c.lre.hsrMode}`);
        this.out(`Switching node type ............ ${c.lre.nodeType}`);
      }
      const t = await readLreTables(this.lab, this.nodeId);
      this.out('\nDAN/VDAN table (remote nodes seen on the redundant LANs)');
      this.out('Index  MAC address        Last seen A    Last seen B    ');
      t.nodes.forEach((n, i) => this.out(`${pad(i + 1, 7)}${pad(n.mac, 19)}${pad(n.lastSeenA, 15)}${pad(n.lastSeenB, 15)}`));
      if (!t.nodes.length) this.out(t.note || '(empty)');
      this.out('\nProxy node table (VDANs behind the interlink)');
      t.proxy.forEach((m, i) => this.out(`${pad(i + 1, 7)}${m}`));
      if (!t.proxy.length) this.out('(empty)');
      return;
    }
    if (w(0) === 'running-config') {
      this.out(this.renderRunningConfig());
      return;
    }
    throw new Error(`Unknown show command. Try: show vlan brief, show port all, show mac-addr-table, show ${c.mode === 'hsr-redbox' ? 'hsr' : 'prp'}`);
  }

  bridgePortList() {
    const c = this.node.config;
    const lre = new Set(c.mode !== 'switch' ? this.cat.lrePorts : []);
    const list = this.lab.ports(this.node).filter((p) => !lre.has(p.id));
    if (c.mode !== 'switch') list.unshift({ id: 'lre', label: c.mode === 'prp-redbox' ? 'prp/1' : 'hsr/1' });
    return list;
  }

  renderRunningConfig() {
    const c = this.node.config;
    const L = ['!', `! ${this.cat.label}`, '!'];
    if (c.ip) {
      const [addr, len] = c.ip.split('/');
      L.push(`network parms ${addr} ${len2mask(Number(len))}${c.gw ? ' ' + c.gw : ''}`);
    }
    if (c.mgmtVlan !== 1) L.push(`network management vlan ${c.mgmtVlan}`);
    L.push('vlan database');
    for (const v of c.vlans) if (v.id !== 1) L.push(` vlan add ${v.id}`, ` name ${v.id} ${v.name}`);
    L.push('exit', 'configure');
    if (c.mode !== 'switch') {
      const p = c.mode.startsWith('prp') ? 'prp' : 'hsr';
      L.push(`${p} operation enable`, `${p} supervision address ${c.lre.supervision}`);
      if (!c.lre.portA) L.push(`${p} port a disable`);
      if (!c.lre.portB) L.push(`${p} port b disable`);
      if (p === 'hsr') L.push(`hsr mode ${c.lre.hsrMode}`, `hsr switching-node-type ${c.lre.nodeType}`);
    }
    for (const p of this.bridgePortList()) {
      const pc = c.ports[p.id];
      if (!pc) continue;
      L.push(`interface ${p.label}`);
      if (pc.pvid && pc.pvid !== 1) L.push(` vlan pvid ${pc.pvid}`);
      for (const t of pc.tagged || []) L.push(` vlan participation include ${t}`, ` vlan tagging ${t}`);
      if (pc.enabled === false) L.push(' shutdown');
      L.push('exit');
    }
    L.push('exit');
    return L.join('\n');
  }

  async ping(target) {
    if (!target) throw new Error('ping <ip>');
    const r = await nsRun(this.lab.nsOf(this.nodeId), 'ping', ['-c', '3', '-W', '1', '-i', '0.3', target], { allowFail: true });
    this.out((r.stdout || r.stderr).trim());
  }
}
