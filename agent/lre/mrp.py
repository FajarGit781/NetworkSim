#!/usr/bin/env python3
"""
Media Redundancy Protocol (IEC 62439-2) for NetworkSim — MRM and MRC roles.

The data plane is the Linux bridge of the device; this daemon is the MRP
control plane:
  * MRM sends MRP_Test frames on both ring ports every test interval.
    If its own test frames come back, the ring is CLOSED and the secondary
    ring port is set to BLOCKING. If test frames are missing for N intervals
    (or an MRC reports MRP_LinkDown) the ring is OPEN and the secondary port
    is set to FORWARDING. Every change sends MRP_TopologyChange and flushes
    the FDB.
  * MRC forwards ring traffic (via the bridge), reports MRP_LinkDown /
    MRP_LinkUp for its ring ports and flushes its FDB on MRP_TopologyChange.

Raw AF_PACKET sockets see MRP frames before the bridge, so a blocked port
still receives test frames. On the MRM, a tc ingress filter keeps MRP frames
out of the bridge (they must not circulate).
"""
import argparse
import json
import os
import select
import socket
import struct
import subprocess
import time

ETH_P_ALL = 0x0003
ETH_P_MRP = 0x88E3
MC_TEST = bytes.fromhex('01154e000001')
MC_CONTROL = bytes.fromhex('01154e000002')
SOL_PACKET = 263
PACKET_IGNORE_OUTGOING = 23

T_OPEN, T_CLOSED = 0, 1
BR_FORWARDING = 3
BR_BLOCKING = 0   # kernel accepts only disabled/forwarding when STP is off; "disabled" blocks data like MRP BLOCKED

RECOVERY = {  # recovery profile -> (test interval s, missed tests before "open", topology change interval ms)
    200: (0.020, 3, 10),
    500: (0.050, 5, 20),
}


def mac_of(ifname):
    with open(f'/sys/class/net/{ifname}/address') as f:
        return bytes.fromhex(f.read().strip().replace(':', ''))


def mac_str(b):
    return ':'.join(f'{x:02x}' for x in b)


def sh(*args):
    subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def bpf_ethertype(sock, ethertype):
    """Kernel-side filter: only deliver frames with this EtherType (keeps the daemon fast under load)."""
    import ctypes
    prog = [
        (0x28, 0, 0, 12),           # ldh [12]
        (0x15, 0, 1, ethertype),    # jeq #ethertype, accept, drop
        (0x06, 0, 0, 0x40000),      # ret #262144
        (0x06, 0, 0, 0),            # ret #0
    ]
    buf = b''.join(struct.pack('HBBI', *ins) for ins in prog)
    fbuf = ctypes.create_string_buffer(buf)
    fprog = struct.pack('HL', len(prog), ctypes.addressof(fbuf))
    sock.setsockopt(socket.SOL_SOCKET, 26, fprog)   # SO_ATTACH_FILTER
    return fbuf                                     # keep alive


def tlv(t, payload):
    return struct.pack('!BB', t, len(payload)) + payload


class Mrp:
    def __init__(self, a):
        self.role = a.role
        self.ports = [a.p1, a.p2]               # [primary, secondary]
        self.bridge = a.bridge
        self.state_path = a.state
        self.prio = 0x8000 if self.role == 'mrm' else 0xA000
        self.mac = mac_of(a.bridge)
        self.uuid = bytes.fromhex(a.uuid) if a.uuid else b'\xff' * 16
        self.interval, self.max_missed, self.tc_interval = RECOVERY.get(a.recovery, RECOVERY[200])
        self.recovery = a.recovery
        self.seq = 0
        self.ring = T_OPEN
        self.transitions = 0
        self.last_rx = 0.0
        self.last_change = time.time()
        self.port_up = {p: self.oper_up(p) for p in self.ports}
        self.stats = {'test_tx': 0, 'test_rx': 0, 'tc_tx': 0, 'tc_rx': 0, 'linkchange_tx': 0, 'linkchange_rx': 0}
        self.events = []
        self.socks = {}
        for p in self.ports:
            # ETH_P_ALL taps run before tc ingress and the bridge, so blocked ports still deliver test frames
            s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
            s.setsockopt(SOL_PACKET, PACKET_IGNORE_OUTGOING, 1)
            self._bpf = getattr(self, '_bpf', []) + [bpf_ethertype(s, ETH_P_MRP)]
            s.bind((p, 0))
            s.setblocking(False)
            self.socks[p] = s
        self.fd2port = {s.fileno(): p for p, s in self.socks.items()}
        if self.role == 'mrm':
            for p in self.ports:   # keep MRP frames out of the MRM's bridge
                sh('tc', 'qdisc', 'replace', 'dev', p, 'clsact')
                sh('tc', 'filter', 'add', 'dev', p, 'ingress', 'pref', '1', 'protocol', '0x88e3', 'matchall', 'action', 'drop')
            # IEC 62439-2: the MRM starts with the secondary port BLOCKED (no loop at power-up);
            # it is opened only when the ring is proven open (test frames missing).
            self.set_port(self.ports[1], BR_BLOCKING)
            self.ring = T_CLOSED
            self.last_rx = time.time() + 0.2      # startup grace before declaring the ring open
        else:
            for p in self.ports:
                self.set_port(p, BR_FORWARDING)
        self.event(f'MRP {self.role.upper()} started on {self.ports[0]} (primary) / {self.ports[1]} (secondary), recovery {self.recovery} ms')

    # ---------- helpers ----------
    def oper_up(self, p):
        try:
            with open(f'/sys/class/net/{p}/operstate') as f:
                return f.read().strip() == 'up'
        except OSError:
            return False

    def event(self, msg):
        self.events.append({'t': time.time(), 'msg': msg})
        self.events = self.events[-50:]

    def set_port(self, p, state):
        sh('bridge', 'link', 'set', 'dev', p, 'state', str(state))

    def port_state(self, p):
        try:
            with open(f'/sys/class/net/{self.bridge}/brif/{p}/state') as f:
                return int(f.read().strip())
        except (OSError, ValueError):
            return None

    def enforce(self):
        """The bridge resets a port to forwarding on carrier changes: re-assert the MRM decision."""
        want = BR_BLOCKING if self.ring == T_CLOSED else BR_FORWARDING
        cur = self.port_state(self.ports[1])
        if cur is not None and cur != want:
            self.set_port(self.ports[1], want)

    def flush(self):
        sh('bridge', 'fdb', 'flush', 'dev', self.bridge, 'dynamic')
        for p in self.ports:
            sh('bridge', 'fdb', 'flush', 'dev', p, 'dynamic')

    def frame(self, dst, body):
        self.seq = (self.seq + 1) & 0xFFFF
        common = tlv(0x01, struct.pack('!H', self.seq) + self.uuid)
        pdu = struct.pack('!H', 0x0001) + body + common + tlv(0x00, b'')
        f = dst + self.mac + struct.pack('!H', ETH_P_MRP) + pdu
        return f + bytes(max(0, 60 - len(f)))

    def send(self, p, f):
        try:
            self.socks[p].send(f)
        except OSError:
            pass

    # ---------- MRM ----------
    def send_tests(self):
        ts = int(time.time() * 1000) & 0xFFFFFFFF
        for role_idx, p in enumerate(self.ports):
            body = tlv(0x02, struct.pack('!H6sHHHI', self.prio, self.mac, role_idx, self.ring, self.transitions, ts))
            self.send(p, self.frame(MC_TEST, body))
            self.stats['test_tx'] += 1

    def send_topology_change(self):
        body = tlv(0x03, struct.pack('!H6sH', self.prio, self.mac, self.tc_interval))
        for p in self.ports:
            self.send(p, self.frame(MC_CONTROL, body))
            self.stats['tc_tx'] += 1

    def ring_closed(self):
        if self.ring == T_CLOSED:
            return
        self.ring = T_CLOSED
        self.transitions += 1
        self.last_change = time.time()
        self.set_port(self.ports[1], BR_BLOCKING)
        self.flush()
        self.send_topology_change()
        self.event(f'Ring CLOSED — secondary port {self.ports[1]} BLOCKING')

    def ring_open(self, why):
        if self.ring == T_OPEN:
            return
        self.ring = T_OPEN
        self.transitions += 1
        self.last_change = time.time()
        self.set_port(self.ports[1], BR_FORWARDING)
        self.flush()
        self.send_topology_change()
        self.event(f'Ring OPEN ({why}) — secondary port {self.ports[1]} FORWARDING')

    # ---------- MRC ----------
    def send_link_change(self, p, up):
        role_idx = self.ports.index(p)
        body = tlv(0x05 if up else 0x04, struct.pack('!6sHHH', self.mac, role_idx, self.tc_interval, 0))
        for q in self.ports:
            if q != p:
                self.send(q, self.frame(MC_CONTROL, body))
        self.stats['linkchange_tx'] += 1
        self.event(f'Port {p} {"UP" if up else "DOWN"} — sent MRP_Link{"Up" if up else "Down"}')

    # ---------- receive ----------
    def handle(self, p, f):
        if len(f) < 18 or struct.unpack('!H', f[12:14])[0] != ETH_P_MRP:
            return
        t = f[16]
        if t == 0x02:                                    # MRP_Test
            sa = f[20:26]
            if self.role == 'mrm' and sa == self.mac:
                self.stats['test_rx'] += 1
                self.last_rx = time.time()
                self.ring_closed()
        elif t == 0x03:                                  # MRP_TopologyChange
            self.stats['tc_rx'] += 1
            if self.role == 'mrc':
                self.flush()
                self.event('MRP_TopologyChange received — FDB flushed')
        elif t in (0x04, 0x05):                          # MRP_LinkDown / LinkUp
            self.stats['linkchange_rx'] += 1
            if self.role == 'mrm' and t == 0x04:
                self.ring_open('MRP_LinkDown from MRC')

    def dump(self):
        st = {
            'role': self.role, 'ring': 'closed' if self.ring == T_CLOSED else 'open',
            'primary': self.ports[0], 'secondary': self.ports[1],
            'blocked': self.ports[1] if (self.role == 'mrm' and self.ring == T_CLOSED) else None,
            'transitions': self.transitions, 'lastChange': self.last_change, 'recovery': self.recovery,
            'mac': mac_str(self.mac), 'ports': {p: ('up' if self.port_up[p] else 'down') for p in self.ports},
            'stats': self.stats, 'events': self.events, 'time': time.time(),
        }
        tmp = self.state_path + '.tmp'
        with open(tmp, 'w') as fh:
            json.dump(st, fh)
        os.replace(tmp, self.state_path)

    def run(self):
        poller = select.poll()
        for s in self.socks.values():
            poller.register(s, select.POLLIN)
        next_test = next_dump = next_link = 0.0
        while True:
            for fd, _ in poller.poll(int(self.interval * 1000 / 2)):
                p = self.fd2port[fd]
                try:
                    while True:
                        self.handle(p, self.socks[p].recv(2048))
                except (BlockingIOError, OSError):
                    pass
            now = time.time()
            if self.role == 'mrm' and now >= next_test:
                self.send_tests()
                next_test = now + self.interval
                if self.ring == T_CLOSED and now - self.last_rx > self.interval * self.max_missed:
                    self.ring_open('MRP_Test frames lost')
            if now >= next_link:
                for p in self.ports:
                    up = self.oper_up(p)
                    if up != self.port_up[p]:
                        self.port_up[p] = up
                        if self.role == 'mrc':
                            self.send_link_change(p, up)
                        else:
                            self.event(f'Ring port {p} {"UP" if up else "DOWN"}')
                            if not up:
                                self.ring_open(f'ring port {p} down')
                if self.role == 'mrm':
                    self.enforce()
                next_link = now + 0.05
            if now >= next_dump:
                self.dump()
                next_dump = now + 0.5


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--role', choices=['mrm', 'mrc'], required=True)
    ap.add_argument('--p1', required=True)
    ap.add_argument('--p2', required=True)
    ap.add_argument('--bridge', default='br0')
    ap.add_argument('--recovery', type=int, default=200)
    ap.add_argument('--uuid', default='')
    ap.add_argument('--state', required=True)
    Mrp(ap.parse_args()).run()


if __name__ == '__main__':
    main()
