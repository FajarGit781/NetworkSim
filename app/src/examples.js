// Ready-made labs shown in the "Examples" menu.
const L = (id, an, ap, bn, bp) => ({ id, a: { node: an, port: ap }, b: { node: bn, port: bp }, up: true });
const N = (id, type, name, x, y, config = {}) => ({ id, type, name, x, y, config });

export const EXAMPLES = [
  {
    name: 'PRP: 2 DANP + LAN A/B',
    topo: {
      nodes: [
        N('d1', 'danp', 'DANP-1', 80, 220, { ip: '10.0.0.1/24' }),
        N('d2', 'plc-m580-prp', 'PLC-M580', 620, 220, { ip: '10.0.0.2/24' }),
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
        N('h1', 'danh', 'IED-1', 340, 40, { ip: '10.1.0.1/24' }),
        N('h2', 'danh', 'IED-2', 600, 220, { ip: '10.1.0.2/24' }),
        N('h3', 'danh', 'IED-3', 340, 400, { ip: '10.1.0.3/24' }),
        N('h4', 'danh', 'IED-4', 80, 220, { ip: '10.1.0.4/24' }),
      ],
      links: [L('r1', 'h1', 'p2', 'h2', 'p1'), L('r2', 'h2', 'p2', 'h3', 'p1'), L('r3', 'h3', 'p2', 'h4', 'p1'), L('r4', 'h4', 'p2', 'h1', 'p1')],
    },
  },
  {
    name: 'HSR ring + RSP RedBox + SCADA',
    topo: {
      nodes: [
        N('rb', 'hirschmann-rsp', 'RSP-RedBox', 340, 60, { mode: 'hsr-redbox', ip: '10.2.0.254/24' }),
        N('pc', 'pc', 'SCADA', 340, -120, { ip: '10.2.0.10/24' }),
        N('h2', 'danh', 'IED-2', 600, 260, { ip: '10.2.0.2/24' }),
        N('h3', 'danh', 'IED-3', 340, 420, { ip: '10.2.0.3/24' }),
        N('h4', 'danh', 'IED-4', 80, 260, { ip: '10.2.0.4/24' }),
      ],
      links: [L('a1', 'rb', 'p2', 'h2', 'p1'), L('a2', 'h2', 'p2', 'h3', 'p1'), L('a3', 'h3', 'p2', 'h4', 'p1'), L('a4', 'h4', 'p2', 'rb', 'p1'), L('a5', 'pc', 'p1', 'rb', 'p3')],
    },
  },
  {
    name: 'M580 PRP: Modicon RedBox + SCADA',
    topo: {
      nodes: [
        N('rs', 'modicon-mcsesr', 'Redundancy-SW', 80, 220, { mode: 'prp-redbox', ip: '10.3.0.250/24' }),
        N('pc', 'pc', 'SCADA', -200, 220, { ip: '10.3.0.10/24' }),
        N('plc', 'plc-m580-prp', 'M580-CPU', 640, 220, { ip: '10.3.0.1/24' }),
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
        N('a', 'plc-m580', 'PLC-1', 80, 40, { ip: '10.4.0.1/24' }),
        N('b', 'pc', 'HMI', 600, 40, { ip: '10.4.0.2/24' }),
        N('c', 'pc', 'Office-PC', 340, 420, { ip: '10.4.0.3/24' }),
      ],
      links: [L('v1', 'a', 'p1', 'sw', 'p1'), L('v2', 'b', 'p1', 'sw', 'p2'), L('v3', 'c', 'p1', 'sw', 'p3')],
    },
  },
];
