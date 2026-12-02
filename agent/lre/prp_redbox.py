#!/usr/bin/env python3
"""
Userspace PRP RedBox (IEC 62439-3 clause 4) for NetworkSim.

The Linux hsr driver supports an interlink only for HSR, so a PRP RedBox is
implemented here with raw AF_PACKET sockets:

  interlink (SANs/VDANs)  --append RCT, LanId A/B-->  port A + port B
  port A / port B         --duplicate discard, strip RCT-->  interlink

It also sends PRP supervision frames for itself and for every VDAN it proxies,
and keeps a DAN/VDAN node table + proxy node table that the agent reads from a
JSON state file.

Usage: prp_redbox.py --a p1 --b p2 --interlink il0 --sup 0 --state /run/netsim/x.json
"""
import argparse
import json
import os
import select
import socket
import struct
import time

ETH_P_ALL = 0x0003
ETH_P_PRP = 0x88FB
ETH_P_8021Q = 0x8100
SOL_PACKET = 263
PACKET_IGNORE_OUTGOING = 23
SUP_INTERVAL = 2.0            # LifeCheckInterval
ENTRY_FORGET = 60.0           # NodeForgetTime
DUP_WINDOW = 0.4              # EntryForgetTime for duplicate discard


def mac_str(b):
    return ':'.join(f'{x:02x}' for x in b)


def open_raw(ifname):
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
    s.setsockopt(SOL_PACKET, PACKET_IGNORE_OUTGOING, 1)
    s.bind((ifname, 0))
    s.setblocking(False)
    return s


def if_mac(ifname):
    with open(f'/sys/class/net/{ifname}/address') as f:
        return bytes.fromhex(f.read().strip().replace(':', ''))


class RedBox:
    def __init__(self, a, b, interlink, sup, state_path):
        self.names = {'A': a, 'B': b, 'I': interlink}
        self.sock = {k: open_raw(v) for k, v in self.names.items()}
        self.fd2port = {s.fileno(): k for k, s in self.sock.items()}
        self.mac = if_mac(a)
        self.sup_dst = bytes([0x01, 0x15, 0x4E, 0x00, 0x01, sup & 0xFF])
        self.seq = {}            # per-source sequence numbers (src mac -> int)
        self.sup_seq = 0
        self.seen = {}           # (src, seq) -> time first received (duplicate discard)
        self.nodes = {}          # remote DAN/VDAN table: mac -> {A, B, type}
        self.proxy = {}          # VDANs behind interlink: mac -> last seen
        self.state_path = state_path
        self.stats = {k: {'rx': 0, 'tx': 0, 'dup_discard': 0, 'wrong_lan': 0,
                          'no_rct': 0, 'sup_rx': 0, 'sup_tx': 0} for k in ('A', 'B', 'I')}

    # ---------- RCT handling ----------
    @staticmethod
    def payload_offset(frame):
        return 16 if struct.unpack('!H', frame[12:14])[0] == ETH_P_8021Q else 12

    def add_rct(self, frame, lan, seq):
        if len(frame) < 60:
            frame = frame + bytes(60 - len(frame))
        lsdu = len(frame) + 6 - 14
        if struct.unpack('!H', frame[12:14])[0] == ETH_P_8021Q:
            lsdu -= 4
        lan_id = 0xA if lan == 'A' else 0xB
        return frame + struct.pack('!HHH', seq & 0xFFFF, (lan_id << 12) | (lsdu & 0x0FFF), ETH_P_PRP)

    @staticmethod
    def parse_rct(frame):
        """Return (seq, lan_char) if the frame ends with a valid RCT, else None."""
        if len(frame) < 20:
            return None
        seq, lan_lsdu, suffix = struct.unpack('!HHH', frame[-6:])
        if suffix != ETH_P_PRP:
            return None
        lsdu = lan_lsdu & 0x0FFF
        expect = len(frame) - 14
        if struct.unpack('!H', frame[12:14])[0] == ETH_P_8021Q:
            expect -= 4
        if lsdu != expect:
            return None
        lan = {0xA: 'A', 0xB: 'B'}.get(lan_lsdu >> 12, '?')
        return seq, lan

    # ---------- supervision ----------
    def supervision_frame(self, node_mac, lan, redbox=False):
        self.sup_seq = (self.sup_seq + 1) & 0xFFFF
        body = struct.pack('!HH', 0x0001, self.sup_seq)         # SupPath 0 | SupVersion 1, SupSequenceNumber
        body += struct.pack('!BB', 20, 6) + node_mac             # TLV1: PRP duplicate discard, MacAddress
        if redbox:
            body += struct.pack('!BB', 30, 6) + self.mac         # TLV2: RedBox MAC
        body += struct.pack('!BB', 0, 0)                         # TLV0: end
        src = self.mac if redbox else node_mac
        frame = self.sup_dst + src + struct.pack('!H', ETH_P_PRP) + body
        return self.add_rct(frame, lan, self.sup_seq)

    def send_supervision(self):
        targets = [(self.mac, False)] + [(bytes.fromhex(m.replace(':', '')), True) for m in self.proxy]
        for mac, is_vdan in targets:
            for lan in ('A', 'B'):
                self.tx(lan, self.supervision_frame(mac, lan, redbox=is_vdan))
                self.stats[lan]['sup_tx'] += 1

    def handle_supervision(self, port, frame):
        off = self.payload_offset(frame) + 2
        body = frame[off:]
        if len(body) < 12:
            return
        tlv_type, tlv_len = body[4], body[5]
        mac = mac_str(body[6:12]) if tlv_type in (20, 21, 23) and tlv_len == 6 else mac_str(frame[6:12])
        redbox = None
        if len(body) >= 20 and body[12] == 30 and body[13] == 6:
            redbox = mac_str(body[14:20])
        e = self.nodes.setdefault(mac, {'A': None, 'B': None, 'type': 'danp'})
        e[port] = time.time()
        e['type'] = 'vdanp' if redbox else 'danp'
        self.stats[port]['sup_rx'] += 1

    # ---------- forwarding ----------
    def tx(self, port, frame):
        try:
            self.sock[port].send(frame)
            self.stats[port]['tx'] += 1
        except OSError:
            pass                 # link down

    def from_interlink(self, frame):
        src = frame[6:12]
        self.proxy[mac_str(src)] = time.time()
        seq = self.seq.get(src, 0)
        self.seq[src] = (seq + 1) & 0xFFFF
        for lan in ('A', 'B'):
            self.tx(lan, self.add_rct(frame, lan, seq))

    def from_lan(self, port, frame):
        src = frame[6:12]
        if mac_str(src) in self.proxy:
            return               # our own VDAN's frame looping back
        ethertype = struct.unpack('!H', frame[self.payload_offset(frame):self.payload_offset(frame) + 2])[0]
        rct = self.parse_rct(frame)
        if ethertype == ETH_P_PRP and frame[:5] == self.sup_dst[:5]:
            self.handle_supervision(port, frame)
            return
        if rct is None:
            self.stats[port]['no_rct'] += 1          # frame from a SAN on this LAN
            self.tx('I', frame)
            return
        seq, lan = rct
        if lan != port:
            self.stats[port]['wrong_lan'] += 1
        now = time.time()
        key = (src, seq)
        e = self.nodes.setdefault(mac_str(src), {'A': None, 'B': None, 'type': 'danp'})
        e[port] = now
        first = self.seen.get(key)
        if first is not None and now - first < DUP_WINDOW:
            self.stats[port]['dup_discard'] += 1
            return
        self.seen[key] = now
        self.tx('I', frame[:-6])

    # ---------- housekeeping ----------
    def expire(self):
        now = time.time()
        self.seen = {k: t for k, t in self.seen.items() if now - t < DUP_WINDOW}
        self.proxy = {m: t for m, t in self.proxy.items() if now - t < ENTRY_FORGET}
        self.nodes = {m: e for m, e in self.nodes.items()
                      if max(e['A'] or 0, e['B'] or 0) > now - ENTRY_FORGET}

    def dump_state(self):
        now = time.time()
        age = lambda t: None if t is None else round((now - t) * 1000)
        state = {
            'mac': mac_str(self.mac),
            'nodes': [{'mac': m, 'lastSeenA': age(e['A']), 'lastSeenB': age(e['B']), 'type': e['type']}
                      for m, e in sorted(self.nodes.items())],
            'proxy': sorted(self.proxy),
            'stats': self.stats,
            'time': now,
        }
        tmp = self.state_path + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(state, f)
        os.replace(tmp, self.state_path)

    def run(self):
        next_sup = next_dump = 0.0
        poller = select.poll()
        for s in self.sock.values():
            poller.register(s, select.POLLIN)
        while True:
            for fd, _ in poller.poll(200):
                port = self.fd2port[fd]
                try:
                    frame = self.sock[port].recv(65535)
                except BlockingIOError:
                    continue
                except OSError:
                    continue
                self.stats[port]['rx'] += 1
                if port == 'I':
                    self.from_interlink(frame)
                else:
                    self.from_lan(port, frame)
            now = time.time()
            if now >= next_sup:
                self.send_supervision()
                next_sup = now + SUP_INTERVAL
            if now >= next_dump:
                self.expire()
                self.dump_state()
                next_dump = now + 0.5


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--a', required=True)
    ap.add_argument('--b', required=True)
    ap.add_argument('--interlink', required=True)
    ap.add_argument('--sup', type=int, default=0)
    ap.add_argument('--state', required=True)
    args = ap.parse_args()
    os.makedirs(os.path.dirname(args.state), exist_ok=True)
    RedBox(args.a, args.b, args.interlink, args.sup, args.state).run()


if __name__ == '__main__':
    main()
