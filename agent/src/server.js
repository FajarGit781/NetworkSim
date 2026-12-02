// NetworkSim agent: HTTP + WebSocket API used by the desktop GUI.
//   GET  /api/health                 -> kernel / feature check
//   GET  /api/catalog                -> device types
//   GET  /api/lab                    -> current topology + run state
//   PUT  /api/lab                    -> sync desired topology {nodes, links}
//   DELETE /api/lab                  -> destroy everything
//   POST /api/links/:id/state {up}   -> plug / unplug a cable
//   GET  /api/nodes/:id/lre          -> PRP/HSR node table, proxy table, counters
//   GET  /api/nodes/:id/ifaces       -> interfaces + counters
//   WS   /ws/console/:id?mode=cli|shell   -> device console
//   WS   /ws/capture/:linkId?side=a|b     -> live pcap stream (binary)
//   WS   /ws/events                  -> topology change notifications
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { Lab } from './lab.js';
import { CATALOG, catalogForGui } from './catalog.js';
import { HiosCli } from './cli/hios.js';
import { readLreTables } from './lre.js';
import { nodeStatus, nodeExec } from './status.js';
import { AlarmMonitor } from './alarms.js';
import { log, run, nsIpJson } from './sh.js';

const PORT = Number(process.env.NETSIM_PORT || 7070);
const HOST = process.env.NETSIM_HOST || '0.0.0.0';
const AGENT_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const lab = new Lab();
const alarms = new AlarmMonitor(lab);

async function health() {
  const kernel = (await run('uname', ['-r'])).stdout.trim();
  const probe = async (args) => {
    const r = await run('ip', ['link', 'add', 'nsimprobe', 'type', 'hsr', ...args], { allowFail: true });
    await run('ip', ['link', 'del', 'nsimprobe'], { allowFail: true });
    return r.ok;
  };
  await run('modprobe', ['hsr'], { allowFail: true });
  await run('ip', ['link', 'add', 'nsimpa', 'type', 'veth', 'peer', 'name', 'nsimpb'], { allowFail: true });
  await run('ip', ['link', 'add', 'nsimpc', 'type', 'veth', 'peer', 'name', 'nsimpd'], { allowFail: true });
  await run('ip', ['link', 'add', 'nsimpe', 'type', 'veth', 'peer', 'name', 'nsimpf'], { allowFail: true });
  const base = ['slave1', 'nsimpa', 'slave2', 'nsimpc'];
  const features = {
    hsr: await probe([...base, 'version', '1']),
    prp: await probe([...base, 'proto', '1']),
    hsrRedbox: await probe([...base, 'interlink', 'nsimpe', 'version', '1']),
    prpRedbox: await probe([...base, 'interlink', 'nsimpe', 'proto', '1']),
  };
  for (const d of ['nsimpa', 'nsimpc', 'nsimpe']) await run('ip', ['link', 'del', d], { allowFail: true });
  for (const t of ['tcpdump', 'lldpd', 'ptp4l', 'python3', 'traceroute']) features[t] = (await run('which', [t], { allowFail: true })).ok;
  features.mstpd = (await run('which', ['mstpd'], { allowFail: true })).ok;
  return { ok: true, kernel, features, version: AGENT_VERSION };
}

function send(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,PUT,POST,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type',
  });
  res.end(JSON.stringify(body));
}

async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString();
  return s ? JSON.parse(s) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (p[0] !== 'api') return send(res, 404, { error: 'not found' });
    if (p[1] === 'health') return send(res, 200, await health());
    if (p[1] === 'catalog') return send(res, 200, catalogForGui());
    if (p[1] === 'lab' && req.method === 'GET') return send(res, 200, lab.snapshot());
    if (p[1] === 'lab' && req.method === 'PUT') return send(res, 200, await lab.sync(await body(req)));
    if (p[1] === 'lab' && req.method === 'DELETE') { await lab.destroyAll(); return send(res, 200, lab.snapshot()); }
    if (p[1] === 'links' && p[3] === 'state' && req.method === 'POST') {
      await lab.setLinkUp(p[2], !!(await body(req)).up);
      return send(res, 200, lab.snapshot());
    }
    if (p[1] === 'stats') return send(res, 200, await lab.stats());
    if (p[1] === 'alarms' && !p[2]) return send(res, 200, alarms.list());
    if (p[1] === 'alarms' && p[2] === 'ack' && req.method === 'POST') { alarms.ack((await body(req)).id || 'all'); return send(res, 200, alarms.list()); }
    if (p[1] === 'nodes' && p[3] === 'status') return send(res, 200, await nodeStatus(lab, p[2]));
    if (p[1] === 'nodes' && p[3] === 'exec' && req.method === 'POST') return send(res, 200, await nodeExec(lab, p[2], await body(req)));
    if (p[1] === 'nodes' && p[3] === 'app' && req.method === 'POST') { lab.appCommand(p[2], await body(req)); return send(res, 200, { ok: true }); }
    if (p[1] === 'nodes' && p[3] === 'config' && req.method === 'POST') {
      const patch = await body(req);
      const cfg = await lab.updateConfig(p[2], (c) => Object.assign(c, patch));
      return send(res, 200, cfg);
    }
    if (p[1] === 'nodes' && p[3] === 'lre') return send(res, 200, await readLreTables(lab, p[2]));
    if (p[1] === 'nodes' && p[3] === 'ifaces') return send(res, 200, await nsIpJson(lab.nsOf(p[2]), 'link', 'show'));
    if (p[1] === 'nodes' && p[3] === 'debug') {
      const t = await readFile(`/sys/kernel/debug/hsr/${lab.lreOf(p[2])}/node_table`, 'utf8').catch((e) => e.message);
      return send(res, 200, { node_table: t });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    log('ERR', e.message);
    return send(res, 400, { error: e.message });
  }
});

// ---------- WebSockets ----------
const wss = new WebSocketServer({ noServer: true });
const eventClients = new Set();
lab.on('changed', () => {
  const msg = JSON.stringify({ type: 'lab', lab: lab.snapshot() });
  for (const c of eventClients) if (c.readyState === 1) c.send(msg);
});
alarms.on('changed', () => {
  const msg = JSON.stringify({ type: 'alarms', ...alarms.list() });
  for (const c of eventClients) if (c.readyState === 1) c.send(msg);
});

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.split('/').filter(Boolean);
    try {
      if (p[1] === 'events') { eventClients.add(ws); ws.on('close', () => eventClients.delete(ws)); return; }
      if (p[1] === 'console') return openConsole(ws, p[2], url.searchParams.get('mode'));
      if (p[1] === 'capture') return openCapture(ws, p[2], url.searchParams.get('side') || 'a');
      ws.close(1008, 'unknown endpoint');
    } catch (e) {
      ws.send(`\r\n\x1b[31m${e.message}\x1b[0m\r\n`);
      ws.close();
    }
  });
});

function openConsole(ws, nodeId, mode) {
  const node = lab.nodes.get(nodeId);
  if (!node) throw new Error(`no node ${nodeId}`);
  const cat = CATALOG[node.type];
  if (cat.cli === 'hios' && mode !== 'shell') {
    const cli = new HiosCli({ lab, nodeId, write: (s) => ws.readyState === 1 && ws.send(s) });
    ws.on('message', (d) => {
      const s = d.toString();
      if (s.startsWith('\x00resize:')) return;
      cli.onData(s);
    });
    cli.start();
    return;
  }
  // Linux shell inside the node's namespace, through a pty provided by `script`.
  const ns = lab.nsOf(nodeId);
  const ps1 = `${node.name || nodeId}:\\w# `;
  const child = spawn('script', ['-qfc', `ip netns exec ${ns} env PS1='${ps1}' TERM=xterm-256color bash --norc -i`, '/dev/null'],
    { env: { ...process.env, TERM: 'xterm-256color' } });
  child.stdout.on('data', (d) => ws.readyState === 1 && ws.send(d.toString()));
  child.stderr.on('data', (d) => ws.readyState === 1 && ws.send(d.toString()));
  child.on('exit', () => ws.readyState === 1 && ws.close());
  ws.on('message', (d) => {
    const s = d.toString();
    if (s.startsWith('\x00resize:')) {
      const [cols, rows] = s.slice(8).split('x').map(Number);
      if (cols && rows) child.stdin.write(`stty cols ${cols} rows ${rows} 2>/dev/null; clear\n`);
      return;
    }
    child.stdin.write(s);
  });
  ws.on('close', () => child.kill('SIGKILL'));
}

function openCapture(ws, linkId, side) {
  const { ns, dev } = lab.captureTarget(linkId, side);
  // -U: packet-buffered, -w -: pcap to stdout. Small snaplen keeps it fast but large enough for full frames.
  const child = spawn('ip', ['netns', 'exec', ns, 'tcpdump', '-i', dev, '-U', '-s', '2048', '-w', '-', '--immediate-mode']);
  child.stdout.on('data', (d) => ws.readyState === 1 && ws.send(d, { binary: true }));
  child.stderr.on('data', (d) => log(`capture ${linkId}:`, d.toString().trim()));
  child.on('exit', () => ws.readyState === 1 && ws.close());
  ws.on('close', () => child.kill('SIGTERM'));
  log(`capture started on ${linkId} side ${side} (${ns}/${dev})`);
}

// ---------- start ----------
await run('mount', ['-t', 'debugfs', 'none', '/sys/kernel/debug'], { allowFail: true });
await run('modprobe', ['hsr'], { allowFail: true });
await lab.destroyAll();
server.listen(PORT, HOST, () => log(`NetworkSim agent listening on ${HOST}:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { log('shutting down'); await lab.destroyAll(); process.exit(0); });
}
