import { decodeIso } from './iso.js';
// Packet dissector for the built-in capture viewer.
// Produces: summary columns, a protocol tree with byte ranges (for hex highlight),
// and a flat field map used by the display filter.

const hex = (n, w = 2) => '0x' + n.toString(16).padStart(w, '0');
const mac = (b, o) => Array.from(b.subarray(o, o + 6), (x) => x.toString(16).padStart(2, '0')).join(':');
const ip4 = (b, o) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`;
const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const ip6 = (b, o) => {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(u16(b, o + i).toString(16));
  return parts.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
};

const ETHERTYPES = {
  0x0800: 'IPv4', 0x0806: 'ARP', 0x86dd: 'IPv6', 0x8100: '802.1Q', 0x892f: 'HSR',
  0x88fb: 'PRP/HSR Supervision', 0x88cc: 'LLDP', 0x88e3: 'MRP', 0x88f7: 'PTP', 0x88a4: 'EtherCAT',
  0x8892: 'PROFINET', 0x88b8: 'GOOSE', 0x88ba: 'Sampled Values',
};

const MAC_NAMES = [
  [/^01:15:4e:00:01:/, 'PRP/HSR-Supervision'],
  [/^ff:ff:ff:ff:ff:ff$/, 'Broadcast'],
  [/^01:80:c2:00:00:00$/, 'STP (Bridge group)'],
  [/^01:80:c2:00:00:0e$/, 'LLDP_Multicast'],
  [/^33:33:/, 'IPv6mcast'],
  [/^01:00:5e:/, 'IPv4mcast'],
];
const macName = (m) => MAC_NAMES.find(([re]) => re.test(m))?.[1];
const macLabel = (m) => (macName(m) ? `${macName(m)} (${m})` : m);

const SUP_TLV = { 0: 'End', 20: 'PRP-DD (duplicate discard)', 21: 'PRP-DA (duplicate accept)', 23: 'HSR', 30: 'RedBox MAC', 31: 'VDAN MAC' };
const ICMP_TYPES = { 0: 'Echo (ping) reply', 3: 'Destination unreachable', 8: 'Echo (ping) request', 11: 'Time exceeded' };
const IP_PROTO = { 1: 'ICMP', 2: 'IGMP', 6: 'TCP', 17: 'UDP', 58: 'ICMPv6' };
const WELL_KNOWN = { 502: 'Modbus/TCP', 102: 'IEC 61850 MMS', 2404: 'IEC 60870-5-104', 44818: 'EtherNet/IP', 2222: 'EtherNet/IP I/O', 161: 'SNMP', 22: 'SSH', 80: 'HTTP', 443: 'HTTPS', 53: 'DNS', 67: 'DHCP', 68: 'DHCP', 123: 'NTP', 319: 'PTP', 320: 'PTP', 5201: 'iperf3' };

// Protocol row colors (like Wireshark coloring rules)
export const COLORS = {
  HSR: '#d6f5d6', PRP: '#e6e0ff', 'PRP-Sup': '#fff3b0', 'HSR-Sup': '#fff3b0',
  ICMP: '#fce0ff', ICMPv6: '#fce0ff', ARP: '#faf0d7', TCP: '#e7e6ff', UDP: '#daeeff', STP: '#e0e0e0',
  'Modbus/TCP': '#c9f2ef', MMS: '#dfeccf', COTP: '#eef3e6', Session: '#eef3e6', LLDP: '#e0e0e0', IPv6: '#eef', default: '#ffffff', error: '#ffb3b3',
};

/** Detect a PRP Redundancy Control Trailer at the end of the frame. */
function findRct(b, payloadStart, vlanTagged) {
  if (b.length < 20) return null;
  const o = b.length - 6;
  if (u16(b, o + 4) !== 0x88fb) return null;
  const lanLsdu = u16(b, o + 2);
  const lsdu = lanLsdu & 0x0fff;
  const expected = b.length - 14 - (vlanTagged ? 4 : 0);
  if (lsdu !== expected) return null;
  const lanNib = lanLsdu >> 12;
  return { o, seq: u16(b, o), lan: lanNib === 0xa ? 'A' : lanNib === 0xb ? 'B' : `?(${hex(lanNib, 1)})`, lsdu };
}

export function decode(b) {
  const tree = [];
  const f = { frame: true, 'frame.len': b.length };
  const protos = ['eth'];
  let proto = 'Ethernet';
  let info = '';
  let src = '';
  let dst = '';

  if (b.length < 14) {
    return { proto: 'Malformed', info: 'Frame too short', src, dst, tree, f, protos, color: COLORS.error };
  }

  // ----- Ethernet II -----
  const eDst = mac(b, 0); const eSrc = mac(b, 6);
  src = eSrc; dst = macName(eDst) || eDst;
  f['eth.dst'] = eDst; f['eth.src'] = eSrc; f['eth.addr'] = [eDst, eSrc];
  const eth = { label: `Ethernet II, Src: ${eSrc}, Dst: ${macLabel(eDst)}`, range: [0, 14], children: [
    { label: `Destination: ${macLabel(eDst)}`, range: [0, 6] },
    { label: `Source: ${eSrc}`, range: [6, 12] },
  ] };
  tree.push(eth);

  let o = 12;
  let type = u16(b, o);
  let vlanTagged = false;

  // ----- 802.3 / LLC (STP) -----
  if (type <= 1500) {
    eth.children.push({ label: `Length: ${type}`, range: [12, 14] });
    if (b[14] === 0x42 && b[15] === 0x42) {
      protos.push('stp');
      proto = 'STP';
      const bpduType = b[20];
      const rootPrio = u16(b, 22);
      const rootMac = mac(b, 24);
      info = `${bpduType === 2 ? 'RST' : 'Conf'}. Root = ${rootPrio}/${rootMac}  Cost = ${u32(b, 30)}  Port = ${hex(u16(b, 42), 4)}`;
      tree.push({ label: 'Logical-Link Control', range: [14, 17] });
      tree.push({ label: 'Spanning Tree Protocol', range: [17, b.length], children: [
        { label: `Protocol Version: ${b[19]}`, range: [19, 20] },
        { label: `BPDU Type: ${hex(bpduType)}`, range: [20, 21] },
        { label: `Root Identifier: ${rootPrio} / ${rootMac}`, range: [22, 30] },
      ] });
    } else { proto = 'LLC'; info = '802.3 frame'; }
    return { proto, info, src, dst, tree, f, protos, color: COLORS[proto] || COLORS.default };
  }

  // ----- VLAN tags -----
  while (type === 0x8100 || type === 0x88a8) {
    const tci = u16(b, o + 2);
    const vid = tci & 0x0fff; const pcp = tci >> 13;
    vlanTagged = true;
    protos.push('vlan');
    f['vlan.id'] = vid; f['vlan.priority'] = pcp;
    const inner = u16(b, o + 4);
    tree.push({ label: `802.1Q Virtual LAN, PRI: ${pcp}, DEI: ${(tci >> 12) & 1}, ID: ${vid}`, range: [o, o + 4], children: [
      { label: `${pcp.toString(2).padStart(3, '0')}. .... .... .... = Priority: ${pcp}`, range: [o + 2, o + 4] },
      { label: `.... .... ${vid.toString(2).padStart(12, '0').replace(/(.{4})/g, '$1 ').trim()} = ID: ${vid}`, range: [o + 2, o + 4] },
      { label: `Type: ${ETHERTYPES[inner] || 'Unknown'} (${hex(inner, 4)})`, range: [o + 4, o + 6] },
    ] });
    o += 4;
    type = inner;
  }
  if (!vlanTagged) eth.children.push({ label: `Type: ${ETHERTYPES[type] || 'Unknown'} (${hex(type, 4)})`, range: [12, 14] });
  f['eth.type'] = type;
  let p = o + 2; // payload start

  // ----- PRP RCT (trailer) – check early so the tree shows it last -----
  const rct = type !== 0x892f ? findRct(b, p, vlanTagged) : null;
  const end = rct ? rct.o : b.length;

  // ----- HSR tag -----
  let hsrNode = null;
  if (type === 0x892f) {
    const pathLsdu = u16(b, p);
    const path = pathLsdu >> 12; const lsdu = pathLsdu & 0x0fff; const seq = u16(b, p + 2);
    const inner = u16(b, p + 4);
    protos.push('hsr');
    f['hsr.path'] = path; f['hsr.lsdu_size'] = lsdu; f['hsr.sequence_nr'] = seq; f['hsr.seqnr'] = seq;
    f['hsr.lan'] = path & 1 ? 'B' : 'A';
    const expLsdu = b.length - p;
    hsrNode = { label: `High-availability Seamless Redundancy (IEC 62439 Part 3), Path: ${path}, SeqNr: ${seq}`, range: [p, p + 6], children: [
      { label: `${path.toString(2).padStart(4, '0')} .... .... .... = Path: ${path} (net id ${path >> 1}, Lane ${path & 1 ? 'B' : 'A'})`, range: [p, p + 2] },
      { label: `.... ${lsdu.toString(2).padStart(12, '0').replace(/(.{4})/g, '$1 ').trim()} = LSDU size: ${lsdu}${lsdu === expLsdu ? ' [correct]' : ` [WRONG, expected ${expLsdu}]`}`, range: [p, p + 2] },
      { label: `Sequence number: ${seq}`, range: [p + 2, p + 4] },
      { label: `Type: ${ETHERTYPES[inner] || 'Unknown'} (${hex(inner, 4)})`, range: [p + 4, p + 6] },
    ] };
    tree.push(hsrNode);
    proto = 'HSR';
    info = `HSR SeqNr=${seq} Path=${path}`;
    type = inner;
    p += 6;
  }

  // ----- Payload by ethertype -----
  if (type === 0x88fb) {
    const isHsr = protos.includes('hsr');
    protos.push(isHsr ? 'hsr_sup' : 'prp_sup', 'supervision');
    const pv = u16(b, p); const supSeq = u16(b, p + 2);
    const children = [
      { label: `${(pv >> 12).toString(2).padStart(4, '0')} .... .... .... = Path: ${pv >> 12}`, range: [p, p + 2] },
      { label: `.... ${(pv & 0xfff).toString(2).padStart(12, '0').replace(/(.{4})/g, '$1 ').trim()} = Version: ${pv & 0xfff}`, range: [p, p + 2] },
      { label: `Sequence number: ${supSeq}`, range: [p + 2, p + 4] },
    ];
    let t = p + 4; let nodeMac = ''; let redbox = '';
    let tlvType0 = null;
    while (t + 2 <= end) {
      const tt = b[t]; const tl = b[t + 1];
      if (tlvType0 === null) tlvType0 = tt;
      const valMac = tl === 6 ? mac(b, t + 2) : '';
      if (tt === 20 || tt === 21 || tt === 23) nodeMac = valMac;
      if (tt === 30) redbox = valMac;
      children.push({ label: `TLV ${tt} (${SUP_TLV[tt] || 'Unknown'}), Length: ${tl}${valMac ? `, MAC: ${valMac}` : ''}`, range: [t, t + 2 + tl] });
      if (tt === 0) break;
      t += 2 + tl;
    }
    const kind = isHsr ? 'HSR' : 'PRP';
    f['supervision.seqnr'] = supSeq; f['supervision.mac'] = nodeMac; f['supervision.redbox'] = redbox;
    tree.push({ label: `${kind} Supervision (IEC 62439 Part 3), ${kind === 'PRP' ? (tlvType0 === 21 ? 'Duplicate Accept' : 'Duplicate Discard') : 'HSR'}`, range: [p, t + 2], children });
    proto = `${kind}-Sup`;
    info = `Supervision Seq=${supSeq} node ${nodeMac}${redbox ? ` via RedBox ${redbox}` : ''}`;
  } else if (type === 0x0806) {
    protos.push('arp'); proto = 'ARP';
    const op = u16(b, p + 6);
    const sha = mac(b, p + 8); const spa = ip4(b, p + 14); const tpa = ip4(b, p + 24);
    f['arp.opcode'] = op; f['arp.src.proto_ipv4'] = spa; f['arp.dst.proto_ipv4'] = tpa;
    info = op === 1 ? `Who has ${tpa}? Tell ${spa}` : op === 2 ? `${spa} is at ${sha}` : `opcode ${op}`;
    tree.push({ label: `Address Resolution Protocol (${op === 1 ? 'request' : op === 2 ? 'reply' : op})`, range: [p, p + 28], children: [
      { label: `Opcode: ${op === 1 ? 'request' : 'reply'} (${op})`, range: [p + 6, p + 8] },
      { label: `Sender MAC address: ${sha}`, range: [p + 8, p + 14] },
      { label: `Sender IP address: ${spa}`, range: [p + 14, p + 18] },
      { label: `Target MAC address: ${mac(b, p + 18)}`, range: [p + 18, p + 24] },
      { label: `Target IP address: ${tpa}`, range: [p + 24, p + 28] },
    ] });
  } else if (type === 0x0800) {
    const ihl = (b[p] & 0x0f) * 4;
    const totLen = u16(b, p + 2); const ttl = b[p + 8]; const pr = b[p + 9];
    const s = ip4(b, p + 12); const d = ip4(b, p + 16);
    protos.push('ip');
    src = s; dst = d;
    Object.assign(f, { 'ip.src': s, 'ip.dst': d, 'ip.addr': [s, d], 'ip.proto': pr, 'ip.ttl': ttl, 'ip.id': u16(b, p + 4) });
    tree.push({ label: `Internet Protocol Version 4, Src: ${s}, Dst: ${d}`, range: [p, p + ihl], children: [
      { label: `Header Length: ${ihl} bytes`, range: [p, p + 1] },
      { label: `Total Length: ${totLen}`, range: [p + 2, p + 4] },
      { label: `Identification: ${hex(u16(b, p + 4), 4)} (${u16(b, p + 4)})`, range: [p + 4, p + 6] },
      { label: `Time to Live: ${ttl}`, range: [p + 8, p + 9] },
      { label: `Protocol: ${IP_PROTO[pr] || pr} (${pr})`, range: [p + 9, p + 10] },
      { label: `Header Checksum: ${hex(u16(b, p + 10), 4)}`, range: [p + 10, p + 12] },
      { label: `Source Address: ${s}`, range: [p + 12, p + 16] },
      { label: `Destination Address: ${d}`, range: [p + 16, p + 20] },
    ] });
    proto = 'IPv4';
    decodeL4(b, p + ihl, Math.min(end, p + totLen), pr, tree, f, protos, (pp, ii) => { proto = pp; info = ii; });
  } else if (type === 0x86dd) {
    const s = ip6(b, p + 8); const d = ip6(b, p + 24); const nh = b[p + 6];
    protos.push('ipv6'); src = s; dst = d; proto = 'IPv6';
    Object.assign(f, { 'ipv6.src': s, 'ipv6.dst': d, 'ipv6.addr': [s, d] });
    tree.push({ label: `Internet Protocol Version 6, Src: ${s}, Dst: ${d}`, range: [p, p + 40], children: [
      { label: `Next Header: ${IP_PROTO[nh] || nh} (${nh})`, range: [p + 6, p + 7] },
      { label: `Hop Limit: ${b[p + 7]}`, range: [p + 7, p + 8] },
    ] });
    decodeL4(b, p + 40, end, nh, tree, f, protos, (pp, ii) => { proto = pp; info = ii; });
  } else if (type === 0x88cc) {
    protos.push('lldp'); proto = 'LLDP'; info = 'LLDP frame';
    tree.push({ label: 'Link Layer Discovery Protocol', range: [p, end] });
  } else if (!hsrNode) {
    proto = ETHERTYPES[type] || `0x${type.toString(16)}`;
    info = `Ethertype ${hex(type, 4)}`;
    tree.push({ label: 'Data', range: [p, end] });
  }

  // ----- PRP trailer -----
  if (rct) {
    protos.push('prp');
    Object.assign(f, { 'prp.sequence_nr': rct.seq, 'prp.seqnr': rct.seq, 'prp.lan': rct.lan, 'prp.lsdu_size': rct.lsdu });
    tree.push({ label: `Parallel Redundancy Protocol (IEC62439 Part 3), LAN: ${rct.lan}, SeqNr: ${rct.seq}`, range: [rct.o, rct.o + 6], children: [
      { label: `Sequence number: ${rct.seq}`, range: [rct.o, rct.o + 2] },
      { label: `${(rct.lan === 'A' ? 0xa : 0xb).toString(2)} .... .... .... = LAN: ${rct.lan === 'A' ? 'LAN A (0xa)' : 'LAN B (0xb)'}`, range: [rct.o + 2, rct.o + 4] },
      { label: `.... ${rct.lsdu.toString(2).padStart(12, '0').replace(/(.{4})/g, '$1 ').trim()} = LSDU size: ${rct.lsdu} [correct]`, range: [rct.o + 2, rct.o + 4] },
      { label: 'PRP suffix: 0x88fb', range: [rct.o + 4, rct.o + 6] },
    ] });
    if (!proto.startsWith('PRP')) info = `${info}  [PRP LAN ${rct.lan} Seq=${rct.seq}]`;
  }
  if (hsrNode && !info.includes('HSR')) info = `${info}  [HSR Seq=${f['hsr.seqnr']} Path=${f['hsr.path']}]`;

  const color = COLORS[proto] || (protos.includes('hsr') ? COLORS.HSR : protos.includes('prp') ? COLORS.PRP : COLORS.default);
  return { proto, info: info.trim(), src, dst, tree, f, protos, color };
}

function decodeL4(b, p, end, pr, tree, f, protos, set) {
  if (pr === 1 || pr === 58) {
    const t = b[p]; const code = b[p + 1];
    protos.push(pr === 1 ? 'icmp' : 'icmpv6');
    f[pr === 1 ? 'icmp.type' : 'icmpv6.type'] = t;
    let info;
    if (pr === 1 && (t === 0 || t === 8)) {
      const id = u16(b, p + 4); const sq = u16(b, p + 6);
      f['icmp.seq'] = sq;
      info = `${ICMP_TYPES[t]}  id=${hex(id, 4)}, seq=${sq}, ttl=${f['ip.ttl']}`;
    } else info = pr === 1 ? (ICMP_TYPES[t] || `Type ${t}`) : `ICMPv6 type ${t}${t === 135 ? ' Neighbor Solicitation' : t === 136 ? ' Neighbor Advertisement' : t === 133 ? ' Router Solicitation' : t === 143 ? ' Multicast Listener Report' : ''}`;
    tree.push({ label: pr === 1 ? 'Internet Control Message Protocol' : 'Internet Control Message Protocol v6', range: [p, end], children: [
      { label: `Type: ${t} (${(pr === 1 && ICMP_TYPES[t]) || ''})`, range: [p, p + 1] },
      { label: `Code: ${code}`, range: [p + 1, p + 2] },
      { label: `Checksum: ${hex(u16(b, p + 2), 4)}`, range: [p + 2, p + 4] },
    ] });
    set(pr === 1 ? 'ICMP' : 'ICMPv6', info);
  } else if (pr === 17) {
    const sp = u16(b, p); const dp = u16(b, p + 2); const len = u16(b, p + 4);
    protos.push('udp');
    Object.assign(f, { 'udp.srcport': sp, 'udp.dstport': dp, 'udp.port': [sp, dp] });
    tree.push({ label: `User Datagram Protocol, Src Port: ${sp}, Dst Port: ${dp}`, range: [p, p + 8], children: [
      { label: `Source Port: ${sp}`, range: [p, p + 2] }, { label: `Destination Port: ${dp}`, range: [p + 2, p + 4] },
      { label: `Length: ${len}`, range: [p + 4, p + 6] },
    ] });
    if (end > p + 8) tree.push({ label: `Data (${end - p - 8} bytes)`, range: [p + 8, end] });
    set(WELL_KNOWN[dp] || WELL_KNOWN[sp] || 'UDP', `${sp} → ${dp} Len=${len - 8}`);
  } else if (pr === 6) {
    const sp = u16(b, p); const dp = u16(b, p + 2); const seq = u32(b, p + 4); const ack = u32(b, p + 8);
    const hl = (b[p + 12] >> 4) * 4; const fl = b[p + 13]; const win = u16(b, p + 14);
    const flags = ['FIN', 'SYN', 'RST', 'PSH', 'ACK', 'URG'].filter((_, i) => fl & (1 << i));
    protos.push('tcp');
    Object.assign(f, { 'tcp.srcport': sp, 'tcp.dstport': dp, 'tcp.port': [sp, dp], 'tcp.flags': fl, 'tcp.seq': seq });
    const plen = Math.max(0, end - p - hl);
    tree.push({ label: `Transmission Control Protocol, Src Port: ${sp}, Dst Port: ${dp}, Seq: ${seq}, Len: ${plen}`, range: [p, p + hl], children: [
      { label: `Source Port: ${sp}`, range: [p, p + 2] }, { label: `Destination Port: ${dp}`, range: [p + 2, p + 4] },
      { label: `Sequence Number (raw): ${seq}`, range: [p + 4, p + 8] }, { label: `Acknowledgment Number (raw): ${ack}`, range: [p + 8, p + 12] },
      { label: `Flags: ${hex(fl, 3)} (${flags.join(', ')})`, range: [p + 12, p + 14] }, { label: `Window: ${win}`, range: [p + 14, p + 16] },
    ] });
    const iso = plen && (sp === 102 || dp === 102) ? decodeIso(b, p + hl, end) : null;
    if (iso) {
      tree.push(...iso.tree);
      protos.push(iso.proto.toLowerCase());
      Object.assign(f, iso.fields);
      set(iso.proto === 'MMS' ? 'MMS' : iso.proto, iso.info);
      return;
    }
    if (plen) tree.push({ label: `${WELL_KNOWN[dp] || WELL_KNOWN[sp] || 'Data'} (${plen} bytes)`, range: [p + hl, end] });
    const app = plen && (WELL_KNOWN[dp] || WELL_KNOWN[sp]);
    set(app || 'TCP', `${sp} → ${dp} [${flags.join(', ')}] Seq=${seq} Win=${win} Len=${plen}`);
  } else {
    tree.push({ label: `Data (protocol ${pr})`, range: [p, end] });
  }
}
