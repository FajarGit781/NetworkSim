// Device catalog: what the GUI palette offers and how each type is emulated.
// role:
//   host   – end device (PC, PLC, HMI, clock…): 1..N NICs, IPs, VLAN sub-interfaces, static routes
//   router – L3 router: N routed ports, IP forwarding, static routes
//   danp   – PRP doubly-attached node: ports A/B joined into a kernel PRP device
//   danh   – HSR doubly-attached node: ports A/B joined into a kernel HSR device
//   switch – managed L2 switch (VLAN-aware Linux bridge, STP, MRP, LLDP, mirroring…);
//            mode 'prp-redbox' / 'hsr-redbox' turns ports 1 and 2 into the LRE A/B ports
//
// Each entry is a *template*: a device profile with its ports, a short description,
// the feature list it emulates, a spec sheet, and a preset configuration (`defaults`)
// that is deep-merged over the role's base config when the node is created.
//
// ports: { count, min, max, label }  – label is a template: {n} = 1-based, {n0} = 0-based
//        or { fixed: [labels…] }

// ---- reusable feature descriptions -----------------------------------------
const F = {
  ip: 'IPv4 static address + default gateway',
  vlanSub: 'VLAN sub-interfaces (802.1Q tagged)',
  routes: 'Static routes',
  lldp: 'LLDP neighbor discovery',
  ptpSlave: 'PTP (IEEE 1588) ordinary clock, slave',
  ptpGm: 'PTP grandmaster (clockClass 6, priority1 10)',
  ptpDac: 'PTP doubly-attached clock on ports A/B (IEC 62439-3 Annex C)',
  mmsSrv: 'IEC 61850 MMS server (TCP 102): data model LD/LN/DO, read, browse, direct-operate control',
  mmsCli: 'IEC 61850 MMS client: association, model browsing, polling, breaker control',
  modbusSrv: 'Modbus/TCP server (holding registers, simulated process values)',
  modbusCli: 'Modbus/TCP client (FC3 polling, RTT, error counters)',
  goosePub: 'IEC 61850 GOOSE publisher (stNum/sqNum, T0..Tmax retransmission)',
  gooseSub: 'IEC 61850 GOOSE subscriber (TAL supervision, sequence check)',
  svPub: 'IEC 61850-9-2LE Sampled Values publisher (4I + 4U, 50/60 Hz)',
  svSub: 'IEC 61850-9-2LE Sampled Values subscriber (rate, smpCnt gaps)',
  prp: 'PRP DANP – duplicate discard, LAN A/B supervision (IEC 62439-3)',
  hsr: 'HSR DANH – ring forwarding, duplicate discard (IEC 62439-3)',
  dantable: 'DAN/VDAN node table, LRE statistics',
  vlan: 'IEEE 802.1Q VLANs (PVID, tagged/untagged, acceptable frames)',
  fdb: 'MAC address table (learning, aging, static entries)',
  stp: 'Spanning Tree (STP/RSTP), bridge/port priority & cost',
  mrp: 'MRP ring (IEC 62439-2) manager / client, 200/500 ms recovery',
  mirror: 'Port mirroring (ingress/egress/both)',
  igmp: 'IGMP snooping',
  stats: 'Port counters, link up/down, speed & duplex',
  tc: 'Per-link delay / loss / rate limit (netem)',
  hiosCli: 'HiOS-style CLI (enable / configure / vlan database / show …)',
  prpRb: 'PRP RedBox – proxies SANs on the interlink onto LAN A/B',
  hsrRb: 'HSR RedBox – SANs on the interlink join the HSR ring',
  proxy: 'Proxy node table (≤ 128 SANs)',
  fwd: 'IP forwarding between ports',
  capture: 'Live capture on every link (pcap / Wireshark)',
};

const HOST_COMMON = [F.ip, F.vlanSub, F.routes, F.lldp, F.tc, F.capture];
const SWITCH_COMMON = [F.vlan, F.fdb, F.stp, F.mrp, F.mirror, F.igmp, F.lldp, F.stats, F.hiosCli, F.tc, F.capture];

// ---- preset building blocks -------------------------------------------------
const ptp = (role, extra = {}) => ({ ptp: { enabled: true, role, domain: 0, priority1: role === 'gm' ? 10 : 128, delay: 'E2E', ...extra } });
const goosePub = (ied, extra = {}) => ({
  enabled: true, gocbRef: `${ied}LD0/LLN0$GO$gcbTrip`, datSet: `${ied}LD0/LLN0$dsTrip`, goID: `${ied}_TRIP`,
  appid: '0x0001', dst: '01:0c:cd:01:00:01', minTime: 4, maxTime: 1000,
  dataset: [false, false, true], names: ['PTRC1.Tr.general', 'XCBR1.Pos.stVal.open', 'XCBR1.Pos.stVal.closed'], ...extra,
});
const svPub = (svID, extra = {}) => ({ enabled: true, svID, appid: '0x4000', dst: '01:0c:cd:04:00:01', freq: 50, samplesPerCycle: 80, current: 100, voltage: 66000, ...extra });
const modbusServer = { enabled: true, port: 502, unit: 1 };
const mmsServer = { enabled: true, port: 102 };
const mmsClient = (extra = {}) => ({ enabled: true, target: '', port: 102, interval: 1000, ...extra });
const modbusClient = (extra = {}) => ({ enabled: true, target: '', port: 502, unit: 1, address: 0, count: 8, interval: 1000, ...extra });

const sw = (o) => ({ role: 'switch', cli: 'hios', icon: 'switch', modes: ['switch'], ...o, defaults: { mode: 'switch', lldp: true, ...(o.defaults || {}) } });

export const CATALOG = {
  // ======================================================================= generic
  pc: {
    label: 'Engineering PC',
    model: 'Generic workstation (Linux)',
    vendor: 'generic',
    role: 'host',
    icon: 'pc',
    description: 'Workstation for configuration and testing: ping, traceroute, tcpdump and any Linux tool from its shell.',
    features: [F.mmsCli, ...HOST_COMMON, F.modbusCli, F.ptpSlave],
    specs: { NICs: '1–4 × 1 GbE', OS: 'Linux shell (namespace)', Tools: 'ping, traceroute, tcpdump, curl' },
    ports: { count: 1, min: 1, max: 4, label: 'eth{n0}' },
    defaults: { ip: '', gw: '', lldp: true },
  },
  scada: {
    label: 'SCADA Server',
    model: 'Generic SCADA / historian server',
    vendor: 'generic',
    role: 'host',
    icon: 'pc',
    description: 'Polls field devices over Modbus/TCP. Has two NICs (control network + office network), is time-synced by PTP and runs LLDP.',
    features: [F.mmsCli, ...HOST_COMMON, F.modbusCli, F.ptpSlave, F.gooseSub],
    specs: { NICs: '2 × 1 GbE', Polling: 'Modbus FC3, 1 s', Time: 'PTP slave, domain 0' },
    ports: { count: 2, min: 1, max: 4, label: 'eth{n0}' },
    defaults: { ip: '', gw: '', lldp: true, apps: { mmsClient: mmsClient(), modbusClient: modbusClient() }, ...ptp('slave') },
  },
  hmi: {
    label: 'HMI Panel',
    model: 'Generic operator panel',
    vendor: 'generic',
    role: 'host',
    icon: 'hmi',
    description: 'Touch panel that reads PLC registers over Modbus/TCP every 500 ms.',
    features: [...HOST_COMMON, F.modbusCli],
    specs: { NICs: '1–2 × 100 Mbit', Polling: 'Modbus FC3, 500 ms', Screen: '12" (simulated)' },
    ports: { count: 1, min: 1, max: 2, label: 'LAN{n}' },
    defaults: { ip: '', gw: '', lldp: true, apps: { modbusClient: modbusClient({ interval: 500, count: 4 }) } },
  },
  router: {
    label: 'L3 Router',
    model: 'Generic router / L3 switch',
    vendor: 'generic',
    role: 'router',
    icon: 'router',
    description: 'Routes between subnets. Each port is a routed interface, with optional VLAN sub-interfaces (router-on-a-stick).',
    features: [F.ip, F.fwd, F.routes, F.vlanSub, F.lldp, F.tc, F.capture],
    specs: { Ports: '2–16 × 1 GbE routed', Routing: 'static, connected' },
    ports: { count: 4, min: 2, max: 16, label: 'ge0/{n0}' },
    defaults: { lldp: true },
  },
  'gps-clock': {
    label: 'GPS Clock (PTP GM)',
    model: 'Generic GNSS grandmaster clock',
    vendor: 'generic',
    role: 'host',
    icon: 'clock',
    description: 'IEEE 1588 grandmaster for the substation / plant: clockClass 6 (locked to GNSS), priority1 10, layer-2 transport.',
    features: [F.ip, F.ptpGm, F.lldp, F.vlanSub, F.capture],
    specs: { NICs: '1–2 × 1 GbE', PTP: 'grandmaster, L2, E2E', Accuracy: 'software timestamps (emulated)' },
    ports: { count: 1, min: 1, max: 2, label: 'PTP{n}' },
    defaults: { ip: '', gw: '', lldp: true, ...ptp('gm') },
  },
  danp: {
    label: 'DANP (PRP node)',
    model: 'Generic DANP',
    vendor: 'generic',
    role: 'danp',
    icon: 'danp',
    description: 'Doubly attached node with PRP: every frame is sent on LAN A and LAN B; the receiver keeps the first copy and discards the duplicate.',
    features: [F.mmsSrv, F.prp, F.dantable, F.ip, F.vlanSub, F.routes, F.ptpDac, F.modbusSrv, F.goosePub, F.gooseSub, F.tc, F.capture],
    specs: { Ports: 'A + B (100 Mbit/1 GbE)', Recovery: '0 ms', Supervision: '01:15:4E:00:01:00, every 2 s' },
    ports: { fixed: ['A', 'B'] },
    defaults: { ip: '', gw: '', supervision: 0 },
  },
  danh: {
    label: 'DANH (HSR node)',
    model: 'Generic DANH',
    vendor: 'generic',
    role: 'danh',
    icon: 'danh',
    description: 'Doubly attached node in an HSR ring: frames go both ways round the ring and the duplicate is discarded. Frames for other nodes are forwarded around the ring.',
    features: [F.mmsSrv, F.hsr, F.dantable, F.ip, F.vlanSub, F.routes, F.ptpDac, F.modbusSrv, F.goosePub, F.gooseSub, F.tc, F.capture],
    specs: { Ports: 'A + B ring ports', Recovery: '0 ms', 'HSR version': 'IEC 62439-3:2012 (v1)', 'Max ring': '50 nodes' },
    ports: { fixed: ['A', 'B'] },
    defaults: { ip: '', gw: '', supervision: 0, hsrVersion: 1 },
  },
  switch: sw({
    label: 'Managed Switch',
    model: 'Generic L2 Managed Switch',
    vendor: 'generic',
    prompt: 'SW',
    description: 'VLAN-aware L2 switch with STP/RSTP, MRP, port mirroring, IGMP snooping and LLDP.',
    features: SWITCH_COMMON,
    specs: { Ports: '2–48 × 1 GbE', 'MAC table': '8k entries, aging 300 s', VLANs: '4094' },
    ports: { count: 8, min: 2, max: 48, label: '1/{n}' },
    defaults: { igmpSnooping: true },
  }),
  'switch-rstp': sw({
    label: 'Managed Switch (RSTP on)',
    model: 'Generic L2 switch, RSTP pre-enabled',
    vendor: 'generic',
    prompt: 'SW',
    description: 'Managed switch with spanning tree already on (fast timers: hello 1 s, forward delay 4 s). Use it to build meshed or ring topologies without loops.',
    features: SWITCH_COMMON,
    specs: { Ports: '2–48 × 1 GbE', STP: 'on, prio 32768, hello 1 s, fwd 4 s, max age 6 s' },
    ports: { count: 8, min: 2, max: 48, label: '1/{n}' },
    defaults: { igmpSnooping: true, stp: { enabled: true, priority: 32768, helloTime: 1, maxAge: 6, forwardDelay: 4 } },
  }),

  // ======================================================== substation (IEC 61850)
  'ied-relay-prp': {
    label: 'Protection Relay IED (PRP)',
    model: 'Generic bay protection relay, IEC 61850 Ed.2',
    vendor: 'iec61850',
    role: 'danp',
    icon: 'ied',
    description: 'Bay protection relay attached to PRP LAN A/B. Publishes a trip/breaker-position GOOSE, subscribes to interlocking GOOSE and is PTP-synchronised.',
    features: [F.mmsSrv, F.prp, F.dantable, F.goosePub, F.gooseSub, F.svSub, F.ptpDac, F.modbusSrv, F.ip, F.vlanSub, F.capture],
    specs: { Ports: 'A + B 100BASE-TX', GOOSE: 'gcbTrip, APPID 0x0001, T0 4 ms / Tmax 1 s', Time: 'PTP slave (power profile)', Protocols: 'MMS (TCP 102), GOOSE, SV, Modbus/TCP' },
    ports: { fixed: ['A', 'B'] },
    defaults: { ip: '', gw: '', supervision: 0, apps: { mmsServer, goosePub: goosePub('IED1'), gooseSub: { enabled: true }, svSub: { enabled: false } }, ...ptp('slave') },
  },
  'ied-relay-hsr': {
    label: 'Protection Relay IED (HSR)',
    model: 'Generic bay protection relay, HSR ring',
    vendor: 'iec61850',
    role: 'danh',
    icon: 'ied',
    description: 'Same relay with HSR ring ports, for station-bus rings. GOOSE goes both ways round the ring, so a broken link loses nothing.',
    features: [F.mmsSrv, F.hsr, F.dantable, F.goosePub, F.gooseSub, F.svSub, F.ptpDac, F.modbusSrv, F.ip, F.vlanSub, F.capture],
    specs: { Ports: 'A + B HSR ring', GOOSE: 'gcbTrip, APPID 0x0001', Time: 'PTP slave', 'HSR version': 'v1' },
    ports: { fixed: ['A', 'B'] },
    defaults: { ip: '', gw: '', supervision: 0, hsrVersion: 1, apps: { mmsServer, goosePub: goosePub('IED1'), gooseSub: { enabled: true } }, ...ptp('slave') },
  },
  'merging-unit': {
    label: 'Merging Unit (SV)',
    model: 'Generic process-bus merging unit, 9-2LE',
    vendor: 'iec61850',
    role: 'danp',
    icon: 'mu',
    description: 'Digitises CT/VT signals and publishes 9-2LE Sampled Values at 80 samples per cycle (4 kHz at 50 Hz). Also publishes breaker status by GOOSE. Runs on process-bus PRP and needs PTP.',
    features: [F.mmsSrv, F.prp, F.svPub, F.goosePub, F.ptpDac, F.dantable, F.ip, F.capture],
    specs: { Ports: 'A + B 100BASE-FX (emulated)', SV: 'MU01, APPID 0x4000, 80 smp/cycle, 4I+4U', Ratings: '100 A / 66 kV', Time: 'PTP slave (required for SV)' },
    ports: { fixed: ['A', 'B'] },
    defaults: {
      ip: '', gw: '', supervision: 0,
      apps: { mmsServer, svPub: svPub('MU01'), goosePub: goosePub('MU1', { appid: '0x0002', dst: '01:0c:cd:01:00:02', goID: 'MU1_XCBR' }) },
      ...ptp('slave'),
    },
  },
  'bay-controller': {
    label: 'Bay Controller (HSR)',
    model: 'Generic bay control unit',
    vendor: 'iec61850',
    role: 'danh',
    icon: 'ied',
    description: 'Bay control unit on the HSR station bus. Subscribes to protection GOOSE and SV, publishes interlocking GOOSE and serves Modbus/TCP to the gateway.',
    features: [F.mmsSrv, F.hsr, F.gooseSub, F.goosePub, F.svSub, F.modbusSrv, F.ptpDac, F.dantable, F.ip, F.capture],
    specs: { Ports: 'A + B HSR ring', Interlocking: 'GOOSE APPID 0x0003', SCADA: 'Modbus/TCP :502' },
    ports: { fixed: ['A', 'B'] },
    defaults: {
      ip: '', gw: '', supervision: 0, hsrVersion: 1,
      apps: { mmsServer, gooseSub: { enabled: true }, svSub: { enabled: true }, modbusServer,
        goosePub: goosePub('BCU1', { appid: '0x0003', dst: '01:0c:cd:01:00:03', goID: 'BCU1_ILOCK', dataset: [true, false], names: ['CILO1.EnaOpn', 'CILO1.EnaCls'] }) },
      ...ptp('slave'),
    },
  },
  'rtu-gateway': {
    label: 'RTU / Gateway',
    model: 'Generic substation gateway (Modbus, routing)',
    vendor: 'iec61850',
    role: 'host',
    icon: 'rtu',
    description: 'Gateway between the station LAN and the control-centre WAN. Routes between its ports, polls IEDs with Modbus/TCP and re-serves the data to SCADA.',
    features: [F.mmsCli, ...HOST_COMMON, F.fwd, F.modbusCli, F.modbusSrv, F.gooseSub, F.ptpSlave],
    specs: { NICs: '2–4 × 1 GbE', Upstream: 'Modbus/TCP server :502', Downstream: 'Modbus/TCP client', Routing: 'IP forwarding on' },
    ports: { count: 2, min: 2, max: 4, label: 'ETH{n}' },
    defaults: { ip: '', gw: '', lldp: true, ipForward: true, apps: { mmsClient: mmsClient(), modbusServer, modbusClient: modbusClient(), gooseSub: { enabled: true } }, ...ptp('slave') },
  },

  // ============================================================== Modicon-style
  'plc-m580': {
    label: 'PLC M580-style (SAN)',
    model: 'M580 CPU (BMEP58-style)',
    vendor: 'modicon',
    role: 'host',
    icon: 'plc',
    description: 'PLC CPU with built-in Ethernet: a service port plus two device-network ports. Serves process values over Modbus/TCP.',
    features: [...HOST_COMMON, F.modbusSrv, F.ptpSlave],
    specs: { Ports: 'ETH1 service + ETH2/ETH3 device network', Protocols: 'Modbus/TCP server :502, EtherNet/IP (not emulated)', 'Scan time': '~10 ms (simulated registers)' },
    ports: { count: 3, min: 1, max: 3, label: 'ETH{n}' },
    defaults: { ip: '', gw: '', lldp: true, apps: { modbusServer } },
  },
  'plc-m580-prp': {
    label: 'PLC M580-style (DANP)',
    model: 'M580 CPU with PRP',
    vendor: 'modicon',
    role: 'danp',
    icon: 'plc',
    description: 'M580 CPU attached directly to PRP LAN A/B, for high-availability architectures.',
    features: [F.prp, F.dantable, F.modbusSrv, F.ptpDac, F.ip, F.vlanSub, F.capture],
    specs: { Ports: 'ETH-A + ETH-B', Recovery: '0 ms', Protocols: 'Modbus/TCP server :502' },
    ports: { fixed: ['ETH-A', 'ETH-B'] },
    defaults: { ip: '', gw: '', supervision: 0, apps: { modbusServer } },
  },
  'modicon-bmecra': {
    label: 'Remote I/O Drop (eX80)',
    model: 'BMECRA-style eX80 remote I/O adapter',
    vendor: 'modicon',
    role: 'host',
    icon: 'rio',
    description: 'Remote I/O drop with two ring ports and a service port. Exposes its I/O image as Modbus registers.',
    features: [...HOST_COMMON, F.modbusSrv],
    specs: { Ports: '2 ring ports + 1 service', 'I/O image': 'Modbus holding registers', Ring: 'use with RSTP/MRP switches' },
    ports: { fixed: ['ETH1', 'ETH2', 'SERVICE'] },
    defaults: { ip: '', gw: '', lldp: true, apps: { modbusServer } },
  },
  'modicon-mcsesr': sw({
    label: 'Redundancy Switch (PRP)',
    model: 'MCSESR-style 4-port PRP RedBox',
    vendor: 'modicon',
    icon: 'redbox',
    prompt: 'MCSESR',
    description: 'PRP RedBox for M580 high-availability architectures: 1/1 = LAN A, 1/2 = LAN B, and 1/3 and 1/4 are interlink ports for single-attached devices (SANs).',
    features: [F.prpRb, F.proxy, F.dantable, ...SWITCH_COMMON],
    specs: { Ports: '4 × 100/1000 copper', PRP: 'RedBox, recovery 0 ms', 'Proxy table': '128 SAN', Also: 'RSTP, MRP' },
    ports: { fixed: ['1/1', '1/2', '1/3', '1/4'] },
    lrePorts: ['p1', 'p2'],
    modes: ['switch', 'prp-redbox'],
    defaults: { mode: 'prp-redbox' },
  }),
  'modicon-mcsesm': sw({
    label: 'Managed Switch (ConneXium-style)',
    model: 'MCSESM-style managed switch',
    vendor: 'modicon',
    prompt: 'MCSESM',
    description: 'Managed industrial switch with RSTP and ring redundancy. RSTP comes on, with fast timers.',
    features: SWITCH_COMMON,
    specs: { Ports: '4–24 × 100/1000', Ring: 'RSTP (on), MRP', 'Max ring': '50 switches' },
    ports: { count: 8, min: 4, max: 24, label: '1/{n}' },
    defaults: { igmpSnooping: true, stp: { enabled: true, priority: 32768, helloTime: 1, maxAge: 6, forwardDelay: 4 } },
  }),

  // ========================================================== Hirschmann-style
  'hirschmann-rsp': sw({
    label: 'RSP (HiOS) PRP/HSR RedBox',
    model: 'RSP-style rail switch, HiOS-3S',
    vendor: 'hirschmann',
    icon: 'redbox',
    prompt: 'RSP',
    description: 'Rail switch for substations. Ports 1/1 and 1/2 can work as a PRP or HSR RedBox, or the switch can run as a plain L2 switch with MRP or RSTP.',
    features: [F.prpRb, F.hsrRb, F.proxy, F.dantable, ...SWITCH_COMMON],
    specs: { Ports: '4–12 (1/1–1/2 LRE A/B)', Redundancy: 'PRP, HSR, MRP, RSTP', 'Proxy table': '128 SAN', OS: 'HiOS-3S style CLI' },
    ports: { count: 6, min: 4, max: 12, label: '1/{n}' },
    lrePorts: ['p1', 'p2'],
    modes: ['switch', 'prp-redbox', 'hsr-redbox'],
    defaults: { igmpSnooping: true },
  }),
  'hirschmann-rsp-prp': sw({
    label: 'RSP – PRP RedBox preset',
    model: 'RSP-style, PRP RedBox mode',
    vendor: 'hirschmann',
    icon: 'redbox',
    prompt: 'RSP',
    description: 'RSP already set up as a PRP RedBox: 1/1 = LAN A, 1/2 = LAN B, and 1/3 onward are interlink ports for SANs.',
    features: [F.prpRb, F.proxy, F.dantable, ...SWITCH_COMMON],
    specs: { 'LAN A': '1/1', 'LAN B': '1/2', Interlink: '1/3 …', Supervision: '01:15:4E:00:01:00' },
    ports: { count: 6, min: 4, max: 12, label: '1/{n}' },
    lrePorts: ['p1', 'p2'],
    modes: ['prp-redbox', 'switch', 'hsr-redbox'],
    defaults: { mode: 'prp-redbox', igmpSnooping: true },
  }),
  'hirschmann-rsp-hsr': sw({
    label: 'RSP – HSR RedBox preset',
    model: 'RSP-style, HSR RedBox (hsrredboxsan)',
    vendor: 'hirschmann',
    icon: 'redbox',
    prompt: 'RSP',
    description: 'RSP already set up as an HSR RedBox (mode H, node type hsrredboxsan): 1/1 and 1/2 are the ring ports, and devices on 1/3 onward join the ring through the RedBox.',
    features: [F.hsrRb, F.proxy, F.dantable, ...SWITCH_COMMON],
    specs: { 'Ring ports': '1/1, 1/2', Interlink: '1/3 …', 'HSR mode': 'modeh', 'Node type': 'hsrredboxsan' },
    ports: { count: 6, min: 4, max: 12, label: '1/{n}' },
    lrePorts: ['p1', 'p2'],
    modes: ['hsr-redbox', 'switch', 'prp-redbox'],
    defaults: { mode: 'hsr-redbox', igmpSnooping: true },
  }),
  'hirschmann-greyhound': sw({
    label: 'GREYHOUND (HiOS) backbone',
    model: 'GRS-style modular switch, HiOS-2A',
    vendor: 'hirschmann',
    prompt: 'GRS',
    description: 'Modular backbone switch: high port count, set up as RSTP root bridge (priority 4096), with IGMP snooping on and a management VLAN.',
    features: SWITCH_COMMON,
    specs: { Ports: '8–28 × 1 GbE', STP: 'RSTP root, priority 4096', Role: 'backbone / core' },
    ports: { count: 16, min: 8, max: 28, label: '1/{n}' },
    defaults: { igmpSnooping: true, stp: { enabled: true, priority: 4096, helloTime: 1, maxAge: 6, forwardDelay: 4 } },
  }),
  'hirschmann-bobcat': sw({
    label: 'BOBCAT (HiOS) rail switch',
    model: 'BRS-style rail switch, HiOS-2A',
    vendor: 'hirschmann',
    prompt: 'BRS',
    description: 'Compact rail switch for the field level. Ports 1/1 and 1/2 are ready to be MRP ring ports.',
    features: SWITCH_COMMON,
    specs: { Ports: '4–12 × 1 GbE', MRP: 'ring ports 1/1, 1/2 (off)', TSN: 'not emulated' },
    ports: { count: 10, min: 4, max: 12, label: '1/{n}' },
    defaults: { igmpSnooping: true },
  }),
  'hirschmann-mrm': sw({
    label: 'BOBCAT – MRP Manager preset',
    model: 'BRS-style, MRP ring manager',
    vendor: 'hirschmann',
    prompt: 'BRS',
    description: 'MRP ring manager (MRM) already configured on 1/1 + 1/2 with 200 ms recovery. Use exactly one per ring.',
    features: SWITCH_COMMON,
    specs: { MRP: 'manager, ring ports 1/1 + 1/2', Recovery: '200 ms profile', Domain: 'mrpdomain-1' },
    ports: { count: 8, min: 4, max: 12, label: '1/{n}' },
    defaults: { igmpSnooping: true, mrp: { enabled: true, role: 'mrm', port1: 'p1', port2: 'p2', recovery: 200 } },
  }),
  'hirschmann-mrc': sw({
    label: 'BOBCAT – MRP Client preset',
    model: 'BRS-style, MRP ring client',
    vendor: 'hirschmann',
    prompt: 'BRS',
    description: 'MRP ring client (MRC) already configured on 1/1 + 1/2. Chain the clients into a ring with one MRP Manager.',
    features: SWITCH_COMMON,
    specs: { MRP: 'client, ring ports 1/1 + 1/2', Recovery: '200 ms profile', Domain: 'mrpdomain-1' },
    ports: { count: 8, min: 4, max: 12, label: '1/{n}' },
    defaults: { igmpSnooping: true, mrp: { enabled: true, role: 'mrc', port1: 'p1', port2: 'p2', recovery: 200 } },
  }),
};

/** Concrete port list of a node: [{id:'p1', label:'1/1'}, …] */
export function portsOf(type, config = {}) {
  const spec = CATALOG[type].ports;
  if (spec.fixed) return spec.fixed.map((label, i) => ({ id: `p${i + 1}`, label }));
  const count = Math.max(spec.min, Math.min(spec.max, Number(config.portCount) || spec.count));
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    label: spec.label.replace('{n0}', String(i)).replace('{n}', String(i + 1)),
  }));
}

/** Catalog as served to the GUI: `ports` is the default concrete port list, `portSpec` the template. */
export function catalogForGui() {
  return Object.fromEntries(Object.entries(CATALOG).map(([type, c]) => [type, { ...c, portSpec: c.ports, ports: portsOf(type, {}) }]));
}

export function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** Default config for switch-role devices (role base + the template's preset). */
export function defaultSwitchConfig(type) {
  const c = CATALOG[type];
  const base = {
    mode: c.defaults.mode ?? 'switch',
    ip: '',
    gw: '',
    location: '',
    contact: '',
    mgmtVlan: 1,
    vlans: [{ id: 1, name: 'default' }],
    // per bridge port ('p3' … or 'lre' for prp/1 / hsr/1):
    //   enabled, name, pvid, untagged[], tagged[], acceptFrames, speed, learning, flood,
    //   stpCost, stpPriority, stormBcastPps
    ports: {},
    lre: {
      supervision: 0,        // last byte of 01:15:4E:00:01:XX
      hsrVersion: 1,
      hsrMode: 'modeh',
      nodeType: 'hsrredboxsan',
      portA: true,
      portB: true,
    },
    stp: { enabled: false, priority: 32768, helloTime: 2, maxAge: 20, forwardDelay: 15 },
    mac: { agingTime: 300, static: [] },
    mirror: { enabled: false, sources: [], dest: '', direction: 'both' },
    mrp: { enabled: false, role: 'mrc', port1: 'p1', port2: 'p2', recovery: 200, domain: 'mrpdomain-1' },
    igmpSnooping: false,
    lldp: true,
  };
  return deepMerge(base, c.defaults);
}

export function defaultHostConfig(type) {
  const base = {
    ip: '',
    gw: '',
    ifaces: {},        // p2…: { ip, mtu, vlans:[{id, ip}] }  (p1 / LRE uses top-level ip)
    routes: [],        // [{ dst:'10.2.0.0/24', via:'10.0.0.254' }]
    lldp: false,
    // industrial applications (see agent/proto/ied.py): goosePub, gooseSub, svPub, svSub, modbusServer, modbusClient
    apps: {},
    ptp: { enabled: false, role: 'auto', domain: 0, priority1: 128, delay: 'E2E' },
  };
  return deepMerge(base, CATALOG[type].defaults);
}
