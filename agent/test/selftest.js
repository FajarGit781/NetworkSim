// End-to-end check of the emulator inside Linux (run as root):
//   sudo node test/selftest.js
// Builds real topologies and verifies redundancy by pinging while cables are cut.
import { Lab } from '../src/lab.js';
import { readLreTables } from '../src/lre.js';
import { run, nsRun } from '../src/sh.js';

const lab = new Lab();
let failed = 0;
const ping = async (from, ip, count = 3) => {
  const r = await nsRun(lab.nsOf(from), 'ping', ['-c', String(count), '-W', '1', '-i', '0.2', ip], { allowFail: true });
  const m = r.stdout.match(/(\d+) received/);
  return Number(m?.[1] ?? 0);
};
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`);
  if (!ok) failed++;
};
const L = (id, an, ap, bn, bp, extra = {}) => ({ id, a: { node: an, port: ap }, b: { node: bn, port: bp }, ...extra });

await run('mount', ['-t', 'debugfs', 'none', '/sys/kernel/debug'], { allowFail: true });
await run('modprobe', ['hsr'], { allowFail: true });
await lab.destroyAll();

// ---------- 1. PRP: two DANPs over LAN A / LAN B switches ----------
console.log('\n== PRP: DANP1 = LAN A + LAN B = DANP2');
await lab.sync({
  nodes: [
    { id: 'd1', type: 'danp', name: 'DANP1', config: { ip: '10.0.0.1/24' } },
    { id: 'd2', type: 'danp', name: 'DANP2', config: { ip: '10.0.0.2/24' } },
    { id: 'swa', type: 'switch', name: 'LAN-A' },
    { id: 'swb', type: 'switch', name: 'LAN-B' },
  ],
  links: [
    L('l1', 'd1', 'p1', 'swa', 'p1'), L('l2', 'd1', 'p2', 'swb', 'p1'),
    L('l3', 'd2', 'p1', 'swa', 'p2'), L('l4', 'd2', 'p2', 'swb', 'p2'),
  ],
});
check('PRP ping both LANs', (await ping('d1', '10.0.0.2')) === 3);
await lab.setLinkUp('l1', false);
check('PRP ping with LAN A cut', (await ping('d1', '10.0.0.2')) === 3);
await lab.setLinkUp('l1', true);
await lab.setLinkUp('l4', false);
check('PRP ping with LAN B cut', (await ping('d1', '10.0.0.2')) === 3);
await lab.setLinkUp('l4', true);
const t1 = await readLreTables(lab, 'd1');
check('PRP node table has DANP2', t1.nodes.length >= 1, JSON.stringify(t1.nodes.map((n) => n.raw)));

// ---------- 2. HSR ring of 3 DANH ----------
console.log('\n== HSR ring: H1 - H2 - H3 - H1');
await lab.destroyAll();
await lab.sync({
  nodes: ['h1', 'h2', 'h3'].map((id, i) => ({ id, type: 'danh', name: id.toUpperCase(), config: { ip: `10.1.0.${i + 1}/24` } })),
  links: [L('r1', 'h1', 'p2', 'h2', 'p1'), L('r2', 'h2', 'p2', 'h3', 'p1'), L('r3', 'h3', 'p2', 'h1', 'p1')],
});
check('HSR ping H1->H3', (await ping('h1', '10.1.0.3')) === 3);
await lab.setLinkUp('r3', false);
check('HSR ping H1->H3 with ring cut', (await ping('h1', '10.1.0.3')) === 3);
await lab.setLinkUp('r3', true);

// ---------- 3. HSR RedBox (RSP-style) with a PC behind it ----------
console.log('\n== HSR RedBox: PC - RSP(redbox) = ring = H2, H3');
await lab.destroyAll();
await lab.sync({
  nodes: [
    { id: 'rb', type: 'hirschmann-rsp', name: 'RSP1', config: { mode: 'hsr-redbox', ip: '10.2.0.254/24' } },
    { id: 'pc', type: 'pc', name: 'PC1', config: { ip: '10.2.0.10/24' } },
    { id: 'h2', type: 'danh', name: 'H2', config: { ip: '10.2.0.2/24' } },
    { id: 'h3', type: 'danh', name: 'H3', config: { ip: '10.2.0.3/24' } },
  ],
  links: [
    L('a1', 'rb', 'p2', 'h2', 'p1'), L('a2', 'h2', 'p2', 'h3', 'p1'), L('a3', 'h3', 'p2', 'rb', 'p1'),
    L('a4', 'pc', 'p1', 'rb', 'p3'),
  ],
});
check('RedBox: PC -> H3', (await ping('pc', '10.2.0.3')) === 3);
check('RedBox: PC -> RedBox mgmt', (await ping('pc', '10.2.0.254')) === 3);
await lab.setLinkUp('a2', false);
check('RedBox: PC -> H3 with ring cut', (await ping('pc', '10.2.0.3')) === 3);
const t3 = await readLreTables(lab, 'rb');
check('RedBox proxy table lists PC', t3.proxy.length >= 1, JSON.stringify(t3.proxy));

// ---------- 4. PRP RedBox (Modicon-style) ----------
console.log('\n== PRP RedBox: PC - MCSESR(redbox) = LAN A/B = DANP');
await lab.destroyAll();
try {
  await lab.sync({
    nodes: [
      { id: 'rb', type: 'modicon-mcsesr', name: 'RS1', config: { mode: 'prp-redbox' } },
      { id: 'pc', type: 'pc', name: 'PC1', config: { ip: '10.3.0.10/24' } },
      { id: 'd2', type: 'plc-m580-prp', name: 'PLC', config: { ip: '10.3.0.2/24' } },
      { id: 'swa', type: 'switch', name: 'LAN-A' },
      { id: 'swb', type: 'switch', name: 'LAN-B' },
    ],
    links: [
      L('b1', 'rb', 'p1', 'swa', 'p1'), L('b2', 'rb', 'p2', 'swb', 'p1'),
      L('b3', 'd2', 'p1', 'swa', 'p2'), L('b4', 'd2', 'p2', 'swb', 'p2'),
      L('b5', 'pc', 'p1', 'rb', 'p3'),
    ],
  });
  check('PRP RedBox: PC -> PLC', (await ping('pc', '10.3.0.2')) === 3);
  await lab.setLinkUp('b1', false);
  check('PRP RedBox: PC -> PLC with LAN A cut', (await ping('pc', '10.3.0.2')) === 3);
} catch (e) {
  check('PRP RedBox build', false, e.message);
}

// ---------- 5. VLAN isolation on a switch ----------
console.log('\n== VLAN: PC1(v10) PC2(v10) PC3(v20) on one switch');
await lab.destroyAll();
await lab.sync({
  nodes: [
    { id: 'sw', type: 'hirschmann-rsp', name: 'SW', config: {
      vlans: [{ id: 1, name: 'default' }, { id: 10, name: 'ctrl' }, { id: 20, name: 'office' }],
      ports: { p1: { pvid: 10 }, p2: { pvid: 10 }, p3: { pvid: 20 } } } },
    { id: 'a', type: 'pc', name: 'A', config: { ip: '10.4.0.1/24' } },
    { id: 'b', type: 'pc', name: 'B', config: { ip: '10.4.0.2/24' } },
    { id: 'c', type: 'pc', name: 'C', config: { ip: '10.4.0.3/24' } },
  ],
  links: [L('v1', 'a', 'p1', 'sw', 'p1'), L('v2', 'b', 'p1', 'sw', 'p2'), L('v3', 'c', 'p1', 'sw', 'p3')],
});
check('VLAN same VLAN reachable', (await ping('a', '10.4.0.2')) === 3);
check('VLAN other VLAN isolated', (await ping('a', '10.4.0.3', 2)) === 0);

await lab.destroyAll();
console.log(`\n${failed ? `${failed} FAILED` : 'ALL PASSED'}`);
process.exit(failed ? 1 : 0);
