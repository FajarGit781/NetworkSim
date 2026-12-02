// Device catalog: what the GUI palette offers and how each type is emulated.
// role:
//   host   – single-attached node (SAN): one port, IP on it
//   danp   – PRP doubly-attached node: ports A/B joined into a kernel PRP device
//   danh   – HSR doubly-attached node: ports A/B joined into a kernel HSR device
//   switch – managed L2 switch (Linux VLAN-aware bridge); optionally a RedBox
//            (mode 'prp-redbox' / 'hsr-redbox' turns ports 1 and 2 into the LRE A/B ports)

const ports = (n, fmt = (i) => `1/${i}`) =>
  Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, label: fmt(i + 1) }));

export const CATALOG = {
  pc: {
    label: 'PC / SCADA',
    vendor: 'generic',
    role: 'host',
    icon: 'pc',
    ports: [{ id: 'p1', label: 'eth0' }],
    defaults: { ip: '', gw: '' },
  },
  'plc-m580': {
    label: 'PLC M580-style (SAN)',
    vendor: 'modicon',
    role: 'host',
    icon: 'plc',
    ports: [{ id: 'p1', label: 'ETH1' }],
    defaults: { ip: '', gw: '' },
  },
  danp: {
    label: 'DANP (PRP node)',
    vendor: 'generic',
    role: 'danp',
    icon: 'danp',
    ports: [{ id: 'p1', label: 'A' }, { id: 'p2', label: 'B' }],
    defaults: { ip: '', gw: '', supervision: 0 },
  },
  'plc-m580-prp': {
    label: 'PLC M580-style (DANP)',
    vendor: 'modicon',
    role: 'danp',
    icon: 'plc',
    ports: [{ id: 'p1', label: 'ETH-A' }, { id: 'p2', label: 'ETH-B' }],
    defaults: { ip: '', gw: '', supervision: 0 },
  },
  danh: {
    label: 'DANH (HSR node)',
    vendor: 'generic',
    role: 'danh',
    icon: 'danh',
    ports: [{ id: 'p1', label: 'A' }, { id: 'p2', label: 'B' }],
    defaults: { ip: '', gw: '', supervision: 0, hsrVersion: 1 },
  },
  switch: {
    label: 'Managed Switch',
    vendor: 'generic',
    role: 'switch',
    icon: 'switch',
    cli: 'hios',
    prompt: 'SW',
    ports: ports(8),
    modes: ['switch'],
    defaults: { mode: 'switch' },
  },
  'hirschmann-rsp': {
    label: 'RSP-style (HiOS) PRP/HSR RedBox',
    vendor: 'hirschmann',
    role: 'switch',
    icon: 'redbox',
    cli: 'hios',
    prompt: 'RSP',
    ports: ports(6),
    lrePorts: ['p1', 'p2'],
    modes: ['switch', 'prp-redbox', 'hsr-redbox'],
    defaults: { mode: 'switch' },
  },
  'modicon-mcsesr': {
    label: 'Modicon-style Redundancy Switch (PRP)',
    vendor: 'modicon',
    role: 'switch',
    icon: 'redbox',
    cli: 'hios',
    prompt: 'MCSESR',
    ports: ports(4),
    lrePorts: ['p1', 'p2'],
    modes: ['switch', 'prp-redbox'],
    defaults: { mode: 'prp-redbox' },
  },
};

/** Default per-switch config shared by all switch-role devices. */
export function defaultSwitchConfig(type) {
  const c = CATALOG[type];
  return {
    mode: c.defaults.mode ?? 'switch',
    ip: '',
    gw: '',
    mgmtVlan: 1,
    vlans: [{ id: 1, name: 'default' }],
    // per bridge port (physical id or 'lre' for prp/1 / hsr/1): pvid, tagged VLANs, admin state
    ports: {},
    lre: {
      supervision: 0,        // last byte of 01:15:4E:00:01:XX
      hsrVersion: 1,
      hsrMode: 'modeh',
      nodeType: 'hsrredboxsan',
      portA: true,
      portB: true,
    },
  };
}
