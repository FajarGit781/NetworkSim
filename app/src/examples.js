// Ready-made labs shown in the "Examples" menu.
const L = (id, an, ap, bn, bp) => ({ id, a: { node: an, port: ap }, b: { node: bn, port: bp }, up: true });
const N = (id, type, name, x, y, config = {}) => ({ id, type, name, x, y, config });

export const EXAMPLES = [
  {
    name: 'PRP: 2 DANP + LAN A/B',
    topo: {
      nodes: [
        N('d1', 'danp', 'DANP-1', 80, 220, { ip: '10.0.0.1/25' }),
        N('d2', 'plc-m580-prp', 'PLC-M580', 620, 220, { ip: '10.0.0.2/25' }),
        N('swa', 'switch', 'LAN-A', 350, 80),
        N('swb', 'switch', 'LAN-B', 350, 360),
      ],
      links: [L('l1', 'd1', 'p1', 'swa', 'p1'), L('l2', 'd1', 'p2', 'swb', 'p1'), L('l3', 'd2', 'p1', 'swa', 'p2'), L('l4', 'd2', 'p2', 'swb', 'p2')],
    },
  },
  {
    name: 'HSR ring: 4 DANH',
    topo: {
      nodes: [
        N('h1', 'danh', 'IED-1', 340, 40, { ip: '10.1.0.1/26' }),
        N('h2', 'danh', 'IED-2', 600, 220, { ip: '10.1.0.2/26' }),
        N('h3', 'danh', 'IED-3', 340, 400, { ip: '10.1.0.3/26' }),
        N('h4', 'danh', 'IED-4', 80, 220, { ip: '10.1.0.4/26' }),
      ],
      links: [L('r1', 'h1', 'p2', 'h2', 'p1'), L('r2', 'h2', 'p2', 'h3', 'p1'), L('r3', 'h3', 'p2', 'h4', 'p1'), L('r4', 'h4', 'p2', 'h1', 'p1')],
    },
  },
  {
    name: 'HSR ring + RSP RedBox + SCADA',
    topo: {
      nodes: [
        N('rb', 'hirschmann-rsp', 'RSP-RedBox', 340, 60, { mode: 'hsr-redbox', ip: '10.2.0.30/27' }),
        N('pc', 'pc', 'SCADA', 340, -120, { ip: '10.2.0.10/27' }),
        N('h2', 'danh', 'IED-2', 600, 260, { ip: '10.2.0.2/27' }),
        N('h3', 'danh', 'IED-3', 340, 420, { ip: '10.2.0.3/27' }),
        N('h4', 'danh', 'IED-4', 80, 260, { ip: '10.2.0.4/27' }),
      ],
      links: [L('a1', 'rb', 'p2', 'h2', 'p1'), L('a2', 'h2', 'p2', 'h3', 'p1'), L('a3', 'h3', 'p2', 'h4', 'p1'), L('a4', 'h4', 'p2', 'rb', 'p1'), L('a5', 'pc', 'p1', 'rb', 'p3')],
    },
  },
  {
    name: 'M580 PRP: Modicon RedBox + SCADA',
    topo: {
      nodes: [
        N('rs', 'modicon-mcsesr', 'Redundancy-SW', 80, 220, { mode: 'prp-redbox', ip: '10.3.0.250/23' }),
        N('pc', 'pc', 'SCADA', -200, 220, { ip: '10.3.0.10/23' }),
        N('plc', 'plc-m580-prp', 'M580-CPU', 640, 220, { ip: '10.3.0.1/23' }),
        N('swa', 'hirschmann-rsp', 'LAN-A', 360, 60),
        N('swb', 'hirschmann-rsp', 'LAN-B', 360, 380),
      ],
      links: [L('b1', 'rs', 'p1', 'swa', 'p1'), L('b2', 'rs', 'p2', 'swb', 'p1'), L('b3', 'plc', 'p1', 'swa', 'p2'), L('b4', 'plc', 'p2', 'swb', 'p2'), L('b5', 'pc', 'p1', 'rs', 'p3')],
    },
  },
  {
    name: 'VLAN: 2 VLANs on RSP switch',
    topo: {
      nodes: [
        N('sw', 'hirschmann-rsp', 'RSP-SW', 340, 200, {
          vlans: [{ id: 1, name: 'default' }, { id: 10, name: 'Control' }, { id: 20, name: 'Office' }],
          ports: { p1: { pvid: 10, untagged: [10] }, p2: { pvid: 10, untagged: [10] }, p3: { pvid: 20, untagged: [20] } },
        }),
        N('a', 'plc-m580', 'PLC-1', 80, 40, { ip: '10.4.0.1/28' }),
        N('b', 'pc', 'HMI', 600, 40, { ip: '10.4.0.2/28' }),
        N('c', 'pc', 'Office-PC', 340, 420, { ip: '10.4.0.3/28' }),
      ],
      links: [L('v1', 'a', 'p1', 'sw', 'p1'), L('v2', 'b', 'p1', 'sw', 'p2'), L('v3', 'c', 'p1', 'sw', 'p3')],
    },
  },
  {
    name: 'Digital substation: MU + IED + GPS (PRP)',
    topo: {
      nodes: [
        N('swa', 'hirschmann-rsp', 'LAN-A', 120, 230),
        N('swb', 'hirschmann-rsp', 'LAN-B', 560, 230),
        N('mu', 'merging-unit', 'MU-Bay1', 120, 450, { ip: '10.4.0.11/26' }),
        N('ied', 'ied-relay-prp', 'Relay-Bay1', 560, 450, { ip: '10.4.0.21/26', apps: { svSub: { enabled: true } } }),
        N('rb', 'hirschmann-rsp-prp', 'RSP-RedBox', 340, 40),
        N('gps', 'gps-clock', 'GPS-Clock', 80, -170, { ip: '10.4.0.1/26' }),
        N('rtu', 'rtu-gateway', 'Gateway', 600, -170, { ip: '10.4.0.40/26', apps: { modbusClient: { enabled: true, target: '10.4.0.30' }, mmsClient: { enabled: true, target: '10.4.0.21' } } }),
        N('plc', 'plc-m580', 'PLC', 340, -200, { ip: '10.4.0.30/26' }),
      ],
      links: [L('a1', 'mu', 'p1', 'swa', 'p1'), L('b1', 'mu', 'p2', 'swb', 'p1'), L('a2', 'ied', 'p1', 'swa', 'p2'), L('b2', 'ied', 'p2', 'swb', 'p2'),
        L('a3', 'rb', 'p1', 'swa', 'p3'), L('b3', 'rb', 'p2', 'swb', 'p3'), L('i1', 'gps', 'p1', 'rb', 'p3'), L('i2', 'plc', 'p1', 'rb', 'p4'), L('i3', 'rtu', 'p1', 'rb', 'p5')],
    },
  },
  {
    name: 'MRP ring: 1 MRM + 3 MRC',
    topo: {
      nodes: [
        N('m', 'hirschmann-mrm', 'BRS-MRM', 340, 20),
        N('c1', 'hirschmann-mrc', 'BRS-1', 620, 220),
        N('c2', 'hirschmann-mrc', 'BRS-2', 340, 420),
        N('c3', 'hirschmann-mrc', 'BRS-3', 60, 220),
        N('scada', 'scada', 'SCADA', 340, -160, { ip: '10.8.0.10/27', ptp: { enabled: false }, apps: { mmsClient: { enabled: false }, modbusClient: { target: '10.8.0.20' } } }),
        N('plc', 'plc-m580', 'PLC', 340, 600, { ip: '10.8.0.20/27' }),
      ],
      links: [L('r1', 'm', 'p1', 'c1', 'p2'), L('r2', 'c1', 'p1', 'c2', 'p2'), L('r3', 'c2', 'p1', 'c3', 'p2'), L('r4', 'c3', 'p1', 'm', 'p2'),
        L('e1', 'scada', 'p1', 'm', 'p3'), L('e2', 'plc', 'p1', 'c2', 'p3')],
    },
  },
];
