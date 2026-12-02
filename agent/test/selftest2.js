// Tests for advanced features. Run isolated from a live lab:
//   sudo NETSIM_PREFIX=ntst NETSIM_VETH=vt node test/selftest2.js [filter]
import { Lab } from '../src/lab.js';
import { nodeStatus } from '../src/status.js';
import { run, nsRun } from '../src/sh.js';

const lab = new Lab();
let failed = 0;
const only = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ping = async (from, ip, count = 3, interval = '0.2') => {
  const r = await nsRun(lab.nsOf(from), 'ping', ['-c', String(count), '-W', '1', '-i', interval, ip], { allowFail: true });
  return Number(r.stdout.match(/(\d+) received/)?.[1] ?? 0);
};
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failed++; };
const L = (id, an, ap, bn, bp) => ({ id, a: { node: an, port: ap }, b: { node: bn, port: bp } });
const section = async (name, fn) => {
  if (only && !name.toLowerCase().includes(only)) return;
  console.log(`\n== ${name}`);
  await lab.destroyAll();
  try { await fn(); } catch (e) { check(`${name} (exception)`, false, e.stack); }
};

await run('modprobe', ['hsr'], { allowFail: true });

await section('ports: dynamic port count', async () => {
  await lab.sync({ nodes: [{ id: 's', type: 'switch', name: 'S', config: { portCount: 24 } }], links: [] });
  let st = await nodeStatus(lab, 's');
  check('switch has 24 ports', st.interfaces.filter((i) => /^p\d+$/.test(i.name)).length === 24);
  await lab.sync({ nodes: [{ id: 's', type: 'switch', name: 'S', config: { portCount: 4 } }], links: [] });
  st = await nodeStatus(lab, 's');
  check('switch reduced to 4 ports', st.interfaces.filter((i) => /^p\d+$/.test(i.name)).length === 4);
});

await section('stp: loop of 3 switches', async () => {
  const sw = (id, prio) => ({ id, type: 'switch', name: id, config: { stp: { enabled: true, priority: prio, forwardDelay: 4, helloTime: 1, maxAge: 6 } } });
  await lab.sync({
    nodes: [sw('s1', 4096), sw('s2', 32768), sw('s3', 32768),
      { id: 'a', type: 'pc', name: 'A', config: { ip: '10.9.0.1/24' } }, { id: 'b', type: 'pc', name: 'B', config: { ip: '10.9.0.2/24' } }],
    links: [L('x1', 's1', 'p1', 's2', 'p1'), L('x2', 's2', 'p2', 's3', 'p1'), L('x3', 's3', 'p2', 's1', 'p2'),
      L('x4', 'a', 'p1', 's1', 'p3'), L('x5', 'b', 'p1', 's3', 'p3')],
  });
  await sleep(10000);
  const stats = await lab.stats();
  const blocked = Object.entries(stats.nodes).flatMap(([n, ps]) => Object.entries(ps).filter(([, p]) => p.stp === 'blocking').map(([p]) => `${n}:${p}`));
  check('exactly one blocked port', blocked.length === 1, JSON.stringify(blocked));
  const st = await nodeStatus(lab, 's2');
  check('s1 is root (prio 4096)', String(st.bridge.rootId).startsWith('1000'), st.bridge.rootId);
  check('ping across STP network', (await ping('a', '10.9.0.2')) === 3);
});

await section('mrp: ring of 4 switches', async () => {
  const sw = (id, role) => ({ id, type: 'hirschmann-rsp', name: id, config: { mrp: { enabled: true, role, port1: 'p1', port2: 'p2', recovery: 200 } } });
  await lab.sync({
    nodes: [sw('m', 'mrm'), sw('c1', 'mrc'), sw('c2', 'mrc'), sw('c3', 'mrc'),
      { id: 'a', type: 'pc', name: 'A', config: { ip: '10.8.0.1/24' } }, { id: 'b', type: 'pc', name: 'B', config: { ip: '10.8.0.2/24' } }],
    links: [L('r1', 'm', 'p1', 'c1', 'p2'), L('r2', 'c1', 'p1', 'c2', 'p2'), L('r3', 'c2', 'p1', 'c3', 'p2'), L('r4', 'c3', 'p1', 'm', 'p2'),
      L('e1', 'a', 'p1', 'm', 'p3'), L('e2', 'b', 'p1', 'c2', 'p3')],
  });
  await sleep(2500);
  let st = await nodeStatus(lab, 'm');
  check('MRM reports ring closed', st.mrp?.ring === 'closed', JSON.stringify(st.mrp?.events?.slice(-2)));
  check('secondary port blocked', ['blocking', 'disabled'].includes(st.bridgePorts.find((b) => b.name === 'p2')?.state));
  check('ping across closed ring', (await ping('a', '10.8.0.2')) === 3);
  // cut a ring link, measure loss with fast ping
  const pinger = nsRun(lab.nsOf('a'), 'ping', ['-c', '100', '-i', '0.01', '-W', '1', '10.8.0.2'], { allowFail: true });
  await sleep(300);
  await lab.setLinkUp('r2', false);
  const r = await pinger;
  const recv = Number(r.stdout.match(/(\d+) received/)?.[1] ?? 0);
  st = await nodeStatus(lab, 'm');
  check('MRM reports ring open after cut', st.mrp?.ring === 'open');
  check('traffic recovers (≤ 30 of 100 pings lost @10ms)', recv >= 70, `received ${recv}/100`);
  await lab.setLinkUp('r2', true);
  await sleep(1500);
  st = await nodeStatus(lab, 'm');
  check('ring closed again after repair', st.mrp?.ring === 'closed');
});

await section('lldp: neighbors', async () => {
  await lab.sync({
    nodes: [{ id: 's1', type: 'hirschmann-rsp', name: 'RSP-A' }, { id: 's2', type: 'switch', name: 'SW-B' }],
    links: [L('l1', 's1', 'p3', 's2', 'p5')],
  });
  await sleep(4500);
  const st = await nodeStatus(lab, 's1');
  check('RSP-A sees SW-B on p3', st.lldp?.some((n) => n.local === 'p3' && n.system === 'SW-B'), JSON.stringify(st.lldp));
});

await section('goose/sv: over PRP', async () => {
  await lab.sync({
    nodes: [
      { id: 'pub', type: 'danp', name: 'IED-PUB', config: { ip: '10.7.0.1/24', apps: {
        goosePub: { enabled: true, gocbRef: 'IED1LD0/LLN0$GO$gcb1', dataset: [false, true, 5] },
        svPub: { enabled: true, svID: 'MU01', samplesPerCycle: 16 } } } },
      { id: 'sub', type: 'danp', name: 'IED-SUB', config: { ip: '10.7.0.2/24', apps: { gooseSub: { enabled: true }, svSub: { enabled: true } } } },
      { id: 'swa', type: 'switch', name: 'A' }, { id: 'swb', type: 'switch', name: 'B' },
    ],
    links: [L('l1', 'pub', 'p1', 'swa', 'p1'), L('l2', 'pub', 'p2', 'swb', 'p1'), L('l3', 'sub', 'p1', 'swa', 'p2'), L('l4', 'sub', 'p2', 'swb', 'p2')],
  });
  await sleep(2500);
  let st = await nodeStatus(lab, 'sub');
  const g = st.apps?.gooseSub?.[0];
  check('subscriber receives GOOSE', g?.rx > 0 && g.valid, JSON.stringify(g));
  check('no out-of-sequence (PRP removes duplicates)', g?.outOfSeq === 0);
  const before = g?.stNum;
  lab.appCommand('pub', { cmd: 'goose-toggle', index: 0 });
  await lab.setLinkUp('l1', false);
  await sleep(1200);
  st = await nodeStatus(lab, 'sub');
  const g2 = st.apps?.gooseSub?.[0];
  check('event delivered with LAN A cut (stNum+1)', g2?.stNum === before + 1 && g2?.values?.[0] === true, JSON.stringify(g2?.values));
  const sv = st.apps?.svSub?.[0];
  check('SV stream received', sv?.rate > 500, JSON.stringify(sv));
});

await section('modbus + routing: client via router', async () => {
  await lab.sync({
    nodes: [
      { id: 'plc', type: 'plc-m580', name: 'PLC', config: { ip: '192.168.10.10/24', gw: '192.168.10.1', apps: { modbusServer: { enabled: true } } } },
      { id: 'rt', type: 'router', name: 'R1', config: { ifaces: { p1: { ip: '192.168.10.1/24' }, p2: { ip: '192.168.20.1/24' } } } },
      { id: 'sc', type: 'pc', name: 'SCADA', config: { ip: '192.168.20.10/24', gw: '192.168.20.1', apps: { modbusClient: { enabled: true, target: '192.168.10.10', interval: 300 } } } },
    ],
    links: [L('l1', 'plc', 'p1', 'rt', 'p1'), L('l2', 'sc', 'p1', 'rt', 'p2')],
  });
  check('routed ping', (await ping('sc', '192.168.10.10')) === 3);
  await sleep(2000);
  const st = await nodeStatus(lab, 'sc');
  check('Modbus client polls OK', st.apps?.modbusClient?.ok > 2, JSON.stringify(st.apps?.modbusClient));
});

await section('host vlan subinterface + trunk', async () => {
  await lab.sync({
    nodes: [
      { id: 'sw', type: 'switch', name: 'SW', config: { vlans: [{ id: 1, name: 'default' }, { id: 30, name: 'v30' }],
        ports: { p1: { pvid: 1, tagged: [30] }, p2: { pvid: 30, untagged: [30] } } } },
      { id: 'a', type: 'pc', name: 'A', config: { ip: '', ifaces: { p1: { vlans: [{ id: 30, ip: '10.30.0.1/24' }] } } } },
      { id: 'b', type: 'pc', name: 'B', config: { ip: '10.30.0.2/24' } },
    ],
    links: [L('l1', 'a', 'p1', 'sw', 'p1'), L('l2', 'b', 'p1', 'sw', 'p2')],
  });
  check('tagged subinterface reaches access port', (await ping('a', '10.30.0.2')) === 3);
});

await section('ptp: grandmaster + slave', async () => {
  await lab.sync({
    nodes: [
      { id: 'gm', type: 'pc', name: 'GPS-Clock', config: { ip: '10.6.0.1/24', ptp: { enabled: true, role: 'gm' } } },
      { id: 'sl', type: 'danh', name: 'IED', config: { ip: '10.6.0.2/24', ptp: { enabled: true, role: 'slave' } } },
      { id: 'sw', type: 'switch', name: 'SW' },
    ],
    links: [L('l1', 'gm', 'p1', 'sw', 'p1'), L('l2', 'sl', 'p1', 'sw', 'p2')],
  });
  await sleep(9000);
  const st = await nodeStatus(lab, 'sl');
  check('PTP slave locked to master', ['SLAVE', 'UNCALIBRATED'].includes(st.ptp?.state) && st.ptp?.delay !== null, JSON.stringify({ ...st.ptp, log: st.ptp?.log?.slice(-3) }));
});

await section('mirror: port mirroring', async () => {
  await lab.sync({
    nodes: [
      { id: 'sw', type: 'switch', name: 'SW', config: { mirror: { enabled: true, sources: ['p1'], dest: 'p3', direction: 'both' } } },
      { id: 'a', type: 'pc', name: 'A', config: { ip: '10.5.0.1/24' } }, { id: 'b', type: 'pc', name: 'B', config: { ip: '10.5.0.2/24' } },
      { id: 'mon', type: 'pc', name: 'MON', config: {} },
    ],
    links: [L('l1', 'a', 'p1', 'sw', 'p1'), L('l2', 'b', 'p1', 'sw', 'p2'), L('l3', 'mon', 'p1', 'sw', 'p3')],
  });
  await ping('a', '10.5.0.2', 2);
  const cap = nsRun(lab.nsOf('mon'), 'timeout', ['3', 'tcpdump', '-n', '-i', 'p1', 'icmp'], { allowFail: true });
  await sleep(500);
  await ping('a', '10.5.0.2', 3);
  const r = await cap;
  const n = (r.stdout.match(/ICMP echo/g) || []).length;
  check('monitor port sees mirrored ICMP', n >= 4, `${n} packets`);
});

await section('ip: subnet masks other than /24', async () => {
  await lab.sync({
    nodes: [
      { id: 'sw', type: 'switch', name: 'SW' },
      { id: 'a', type: 'pc', name: 'A', config: { ip: '10.20.0.1/25' } },
      { id: 'b', type: 'pc', name: 'B', config: { ip: '10.20.0.100/255.255.255.128' } },
      { id: 'c', type: 'pc', name: 'C', config: { ip: '10.20.0.130 255.255.255.128' } },
      { id: 'd', type: 'pc', name: 'D', config: { ip: '10.20.0.131/30' } },
    ],
    links: [L('l1', 'a', 'p1', 'sw', 'p1'), L('l2', 'b', 'p1', 'sw', 'p2'), L('l3', 'c', 'p1', 'sw', 'p3'), L('l4', 'd', 'p1', 'sw', 'p4')],
  });
  const st = await nodeStatus(lab, 'b');
  check('dotted mask applied as /25', st.interfaces.find((i) => i.name === 'p1')?.addrs.includes('10.20.0.100/25'), JSON.stringify(st.interfaces.map((i) => i.addrs)));
  check('same /25: A reaches B', (await ping('a', '10.20.0.100')) === 3);
  check('"ip mask" form: C reaches D (/25 and /30 overlap)', (await ping('c', '10.20.0.131')) === 3);
  check('different /25: A cannot reach C', (await ping('a', '10.20.0.130', 2)) === 0);
});

await section('alarms: loop storm, MAC flapping, PRP LAN loss', async () => {
  const { AlarmMonitor } = await import('../src/alarms.js');
  const mon = new AlarmMonitor(lab);
  try {
    await lab.sync({
      nodes: [{ id: 's1', type: 'switch', name: 'S1' }, { id: 's2', type: 'switch', name: 'S2' }, { id: 's3', type: 'switch', name: 'S3' },
        { id: 'a', type: 'pc', name: 'A', config: { ip: '10.3.0.1/24' } }],
      links: [L('x1', 's1', 'p1', 's2', 'p1'), L('x2', 's2', 'p2', 's3', 'p1'), L('x3', 's3', 'p2', 's1', 'p2'), L('x4', 'a', 'p1', 's1', 'p3')],
    });
    await nsRun(lab.nsOf('a'), 'arping', ['-c', '1', '-w', '1', '-I', 'p1', '10.3.0.9'], { allowFail: true });
    await nsRun(lab.nsOf('a'), 'ping', ['-c', '2', '-W', '1', '-b', '10.3.0.255'], { allowFail: true });
    await sleep(7000);
    const act = mon.list().active;
    check('broadcast storm / loop alarm raised', act.some((x) => /storm|flapping/i.test(x.text)), JSON.stringify(act.map((x) => x.text.slice(0, 80))));
    await lab.destroyAll();
    await lab.sync({
      nodes: [{ id: 'swa', type: 'switch', name: 'LAN-A' }, { id: 'swb', type: 'switch', name: 'LAN-B' },
        { id: 'd1', type: 'danp', name: 'D1', config: { ip: '10.2.0.1/24' } }, { id: 'd2', type: 'danp', name: 'D2', config: { ip: '10.2.0.2/24' } }],
      links: [L('l1', 'd1', 'p1', 'swa', 'p1'), L('l2', 'd1', 'p2', 'swb', 'p1'), L('l3', 'd2', 'p1', 'swa', 'p2'), L('l4', 'd2', 'p2', 'swb', 'p2')],
    });
    await lab.setLinkUp('l1', false);
    await sleep(4500);
    const act2 = mon.list().active;
    check('PRP LAN A lost alarm', act2.some((x) => x.source === 'd1' && /LAN A lost/.test(x.text)), JSON.stringify(act2.map((x) => x.text.slice(0, 80))));
    check('cable cut alarm', act2.some((x) => x.source === 'l1'));
    await lab.setLinkUp('l1', true);
    await sleep(4500);
    check('PRP alarm cleared after repair', !mon.list().active.some((x) => x.source === 'd1') && mon.list().history.some((x) => x.source === 'd1'));
  } finally { clearInterval(mon.timer); }
});

await section('templates: digital substation presets', async () => {
  const { CATALOG } = await import('../src/catalog.js');
  const T = (id, type, cfg = {}) => ({ id, type, name: id, config: { ...structuredClone(CATALOG[type].defaults), ...cfg } });
  await lab.sync({
    nodes: [
      T('swa', 'switch'), T('swb', 'switch'),
      T('mu', 'merging-unit', { ip: '10.4.0.11/24' }),
      T('ied', 'ied-relay-prp', { ip: '10.4.0.21/24', apps: { ...CATALOG['ied-relay-prp'].defaults.apps, svSub: { enabled: true } } }),
      T('rb', 'hirschmann-rsp-prp'),
      T('gps', 'gps-clock', { ip: '10.4.0.1/24' }),
      T('plc', 'plc-m580', { ip: '10.4.0.30/24' }),
      T('rtu', 'rtu-gateway', { ip: '10.4.0.40/24', apps: { ...CATALOG['rtu-gateway'].defaults.apps, modbusClient: { enabled: true, target: '10.4.0.30', interval: 300 }, mmsClient: { enabled: true, target: '10.4.0.21', interval: 300 } } }),
    ],
    links: [L('a1', 'mu', 'p1', 'swa', 'p1'), L('b1', 'mu', 'p2', 'swb', 'p1'), L('a2', 'ied', 'p1', 'swa', 'p2'), L('b2', 'ied', 'p2', 'swb', 'p2'),
      L('a3', 'rb', 'p1', 'swa', 'p3'), L('b3', 'rb', 'p2', 'swb', 'p3'), L('i1', 'gps', 'p1', 'rb', 'p3'), L('i2', 'plc', 'p1', 'rb', 'p4'), L('i3', 'rtu', 'p1', 'rb', 'p5')],
  });
  await sleep(9000);
  const ied = await nodeStatus(lab, 'ied');
  const sv = ied.apps?.svSub?.[0];
  check('IED receives 9-2LE SV from merging unit (80 smp/cycle)', sv?.rate > 2500, JSON.stringify({ rate: sv?.rate, lost: sv?.lost }));
  check('IED receives MU breaker GOOSE', ied.apps?.gooseSub?.some((g) => g.goID === 'MU1_XCBR' && g.valid), JSON.stringify(ied.apps?.gooseSub?.map((g) => g.goID)));
  check('IED PTP slave synced to GPS clock via PRP RedBox', ['SLAVE', 'UNCALIBRATED'].includes(ied.ptp?.state) && ied.ptp?.delay !== null, JSON.stringify({ state: ied.ptp?.state, gm: ied.ptp?.gm, log: ied.ptp?.log?.slice(-2) }));
  const rtu = await nodeStatus(lab, 'rtu');
  check('RTU polls PLC over Modbus/TCP', rtu.apps?.modbusClient?.ok > 2, JSON.stringify(rtu.apps?.modbusClient));
  check('RTU reaches IED through RedBox', (await ping('rtu', '10.4.0.21')) === 3);
  const mc = rtu.apps?.mmsClient;
  check('MMS client associated and browsed IED model', !mc?.error && mc?.domains?.includes('iedPROT') && mc?.model?.iedPROT?.includes('XCBR1'), JSON.stringify({ error: mc?.error, domains: mc?.domains }));
  check('MMS read: XCBR1 Pos closed, MMXU1 current', mc?.values?.['iedPROT/XCBR1.ST.Pos.stVal'] === 'on' && mc?.values?.['iedMEAS/MMXU1.MX.A.phsA.cVal.mag.f'] > 50, JSON.stringify(mc?.values && Object.entries(mc.values).slice(0, 6)));
  const st0 = (await nodeStatus(lab, 'ied')).apps?.goosePub?.stNum;
  lab.appCommand('rtu', { cmd: 'mms-operate', ref: 'iedPROT/CSWI1', close: false });
  await sleep(1500);
  const ied2 = await nodeStatus(lab, 'ied');
  const rtu2 = await nodeStatus(lab, 'rtu');
  check('MMS operate opens breaker on IED', ied2.apps?.mmsServer?.breaker === 'off' && /success/.test(rtu2.apps?.mmsClient?.lastCmd), rtu2.apps?.mmsClient?.lastCmd);
  check('breaker change published by GOOSE (stNum+1)', ied2.apps?.goosePub?.stNum === st0 + 1, `${st0} -> ${ied2.apps?.goosePub?.stNum}`);
  check('MMS client sees breaker open', rtu2.apps?.mmsClient?.values?.['iedPROT/XCBR1.ST.Pos.stVal'] === 'off');
});

await lab.destroyAll();
console.log(`\n${failed ? `${failed} FAILED` : 'ALL PASSED'}`);
process.exit(failed ? 1 : 0);
