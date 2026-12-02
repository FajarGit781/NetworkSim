#!/usr/bin/env python3
"""
Industrial application runner for an end device in NetworkSim.

Features (each optional, configured by a JSON document on argv[1]):
  goosePub  – IEC 61850-8-1 GOOSE publisher (stNum/sqNum, retransmission T0..Tmax,
              boolean/int/float dataset; values changed by commands on stdin)
  gooseSub  – GOOSE subscriber: per-gocb status, stNum/sqNum tracking, TAL expiry,
              out-of-sequence counting
  svPub     – IEC 61850-9-2LE Sampled Values publisher (4 I + 4 U, 50/60 Hz)
  svSub     – SV subscriber: rate, smpCnt gaps, last values
  modbusServer – Modbus/TCP server (holding registers / coils, simulated process values)
  modbusClient – Modbus/TCP client polling a server (FC3), response time, errors

Commands on stdin (one JSON per line):
  {"cmd":"goose-set","index":0,"value":true}
  {"cmd":"goose-toggle","index":0}
  {"cmd":"modbus-write","reg":0,"value":123}
State is written to the file given as argv[2].
"""
import asyncio
import json
import math
import os
import socket
import struct
import sys
import time

import mms

ETH_P_ALL = 0x0003
ETH_P_GOOSE = 0x88B8
ETH_P_SV = 0x88BA
ETH_P_8021Q = 0x8100


def mac_bytes(s):
    return bytes.fromhex(s.replace(':', '').replace('-', ''))


def mac_str(b):
    return ':'.join(f'{x:02x}' for x in b)


# ---------------- BER helpers ----------------
def ber_len(n):
    if n < 0x80:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    return bytes([0x80 | len(b)]) + b


def tlv(tag, value):
    return bytes([tag]) + ber_len(len(value)) + value


def ber_int(n, size=None):
    if size:
        return n.to_bytes(size, 'big', signed=False)
    if n == 0:
        return b'\x00'
    b = n.to_bytes((n.bit_length() + 8) // 8, 'big', signed=True)
    return b


def utc_time(t):
    sec = int(t)
    frac = int((t - sec) * (1 << 24)) & 0xFFFFFF
    return struct.pack('!I', sec) + frac.to_bytes(3, 'big') + b'\x0a'   # quality: 10 bits accuracy


def parse_ber(buf, off, end):
    """Yield (tag, value_start, value_end)."""
    while off < end:
        tag = buf[off]
        off += 1
        ln = buf[off]
        off += 1
        if ln & 0x80:
            n = ln & 0x7F
            ln = int.from_bytes(buf[off:off + n], 'big')
            off += n
        yield tag, off, off + ln
        off += ln


def ber_uint(b):
    return int.from_bytes(b, 'big', signed=False)


def decode_data(buf, s, e):
    out = []
    for tag, vs, ve in parse_ber(buf, s, e):
        v = buf[vs:ve]
        if tag == 0x83:
            out.append(bool(v[0]) if v else False)
        elif tag == 0x85:
            out.append(int.from_bytes(v, 'big', signed=True))
        elif tag == 0x86:
            out.append(int.from_bytes(v, 'big'))
        elif tag == 0x87 and len(v) == 5:
            out.append(round(struct.unpack('!f', v[1:])[0], 3))
        elif tag == 0x84:
            out.append('bits:' + v[1:].hex())
        else:
            out.append(v.hex())
    return out


def encode_value(v):
    if isinstance(v, bool):
        return tlv(0x83, b'\x01' if v else b'\x00')
    if isinstance(v, int):
        return tlv(0x85, ber_int(v))
    if isinstance(v, float):
        return tlv(0x87, b'\x08' + struct.pack('!f', v))
    return tlv(0x8A, str(v).encode())


# ---------------- frame I/O ----------------
class Port:
    def __init__(self, ifname):
        self.ifname = ifname
        self.sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
        self.sock.setsockopt(263, 23, 1)   # SOL_PACKET, PACKET_IGNORE_OUTGOING: don't see our own frames
        self.sock.bind((ifname, 0))
        self.sock.setblocking(False)
        with open(f'/sys/class/net/{ifname}/address') as f:
            self.mac = mac_bytes(f.read().strip())

    def send(self, frame):
        try:
            self.sock.send(frame)
        except OSError:
            pass


def l2_header(dst, src, ethertype, vlan, prio):
    if vlan is not None and vlan != '' and int(vlan) >= 0:
        tci = (int(prio) << 13) | (int(vlan) & 0x0FFF)
        return dst + src + struct.pack('!HHH', ETH_P_8021Q, tci, ethertype)
    return dst + src + struct.pack('!H', ethertype)


# ---------------- GOOSE publisher ----------------
class GoosePub:
    def __init__(self, port, c, state):
        self.p = port
        self.c = c
        self.st = state
        self.dst = mac_bytes(c.get('dst', '01:0c:cd:01:00:01'))
        self.appid = int(str(c.get('appid', '0x0001')), 0)
        self.gocb = c.get('gocbRef', 'IED1LD0/LLN0$GO$gcbTrip')
        self.datset = c.get('datSet', 'IED1LD0/LLN0$dsTrip')
        self.goid = c.get('goID', 'IED1_TRIP')
        self.conf_rev = int(c.get('confRev', 1))
        self.t0 = float(c.get('minTime', 4)) / 1000      # first retransmission
        self.tmax = float(c.get('maxTime', 1000)) / 1000  # heartbeat
        self.values = list(c.get('dataset', [False, False, True]))
        self.names = list(c.get('names', [f'Value{i + 1}' for i in range(len(self.values))]))
        self.st_num = 1
        self.sq_num = 0
        self.t_event = time.time()
        self.interval = self.t0
        self.next_tx = 0
        self.tx = 0
        self.publish_state()

    def publish_state(self):
        self.st['goosePub'] = {
            'gocbRef': self.gocb, 'datSet': self.datset, 'goID': self.goid, 'appid': f'0x{self.appid:04x}',
            'stNum': self.st_num, 'sqNum': self.sq_num, 'values': self.values, 'names': self.names,
            'interval_ms': round(self.interval * 1000, 1), 'tx': self.tx, 'lastEvent': self.t_event,
        }

    def change(self, idx, value):
        if idx >= len(self.values):
            return
        if self.values[idx] == value:
            return
        self.values[idx] = value
        self.st_num += 1
        self.sq_num = 0
        self.t_event = time.time()
        self.interval = self.t0
        self.next_tx = 0          # send immediately

    def change_many(self, changes):
        """Several dataset values changed by one event -> a single stNum increment."""
        changed = False
        for idx, value in changes.items():
            if idx < len(self.values) and self.values[idx] != value:
                self.values[idx] = value
                changed = True
        if changed:
            self.st_num += 1
            self.sq_num = 0
            self.t_event = time.time()
            self.interval = self.t0
            self.next_tx = 0

    def frame(self):
        tal = int(self.interval * 2 * 1000) + 10
        data = b''.join(encode_value(v) for v in self.values)
        pdu = (tlv(0x80, self.gocb.encode()) + tlv(0x81, ber_int(tal)) + tlv(0x82, self.datset.encode()) +
               tlv(0x83, self.goid.encode()) + tlv(0x84, utc_time(self.t_event)) + tlv(0x85, ber_int(self.st_num)) +
               tlv(0x86, ber_int(self.sq_num)) + tlv(0x87, b'\x00') + tlv(0x88, ber_int(self.conf_rev)) +
               tlv(0x89, b'\x00') + tlv(0x8A, ber_int(len(self.values))) + tlv(0xAB, data))
        apdu = tlv(0x61, pdu)
        body = struct.pack('!HHHH', self.appid, 8 + len(apdu), 0, 0) + apdu
        return l2_header(self.dst, self.p.mac, ETH_P_GOOSE, self.c.get('vlan'), self.c.get('priority', 4)) + body

    def tick(self, now):
        if now < self.next_tx:
            return
        self.p.send(self.frame())
        self.tx += 1
        self.sq_num += 1
        self.next_tx = now + self.interval
        self.interval = min(self.tmax, self.interval * 2)
        self.publish_state()


# ---------------- SV publisher ----------------
class SvPub:
    def __init__(self, port, c, state):
        self.p = port
        self.c = c
        self.st = state
        self.dst = mac_bytes(c.get('dst', '01:0c:cd:04:00:01'))
        self.appid = int(str(c.get('appid', '0x4000')), 0)
        self.svid = c.get('svID', 'MU01')
        self.freq = float(c.get('freq', 50))
        self.spc = int(c.get('samplesPerCycle', 80))
        self.rate = self.freq * self.spc
        self.amp_i = float(c.get('current', 100.0))      # A
        self.amp_u = float(c.get('voltage', 66000.0))     # V (phase)
        self.smp = 0
        self.t_start = time.time()
        self.sent = 0
        self.fault = False

    def frame(self):
        t = self.smp / self.rate
        vals = []
        for k, amp, scale in ((0, self.amp_i * (8 if self.fault else 1), 1000), (1, self.amp_u, 100)):
            ph = [math.sqrt(2) * amp * math.sin(2 * math.pi * self.freq * t - i * 2 * math.pi / 3) for i in range(3)]
            for v in ph + [sum(ph)]:
                vals.append(struct.pack('!iI', int(v * scale), 0))
        seq = b''.join(vals)
        asdu = (tlv(0x80, self.svid.encode()) + tlv(0x82, struct.pack('!H', self.smp % (int(self.rate)))) +
                tlv(0x83, struct.pack('!I', 1)) + tlv(0x85, b'\x02') + tlv(0x87, seq))
        pdu = tlv(0x60, tlv(0x80, b'\x01') + tlv(0xA2, tlv(0x30, asdu)))
        body = struct.pack('!HHHH', self.appid, 8 + len(pdu), 0, 0) + pdu
        return l2_header(self.dst, self.p.mac, ETH_P_SV, self.c.get('vlan'), self.c.get('priority', 4)) + body

    def tick(self, now):
        due = int((now - self.t_start) * self.rate)
        burst = 0
        while self.sent < due and burst < 400:
            self.p.send(self.frame())
            self.smp += 1
            self.sent += 1
            burst += 1
        if self.sent < due - self.rate:        # fell far behind: resync
            self.sent = due
        self.st['svPub'] = {'svID': self.svid, 'appid': f'0x{self.appid:04x}', 'rate': self.rate,
                            'smpCnt': self.smp % int(self.rate), 'sent': self.sent, 'fault': self.fault}


# ---------------- subscribers ----------------
class Subscriber:
    def __init__(self, port, cfg, state):
        self.p = port
        self.st = state
        self.goose = {}
        self.sv = {}
        self.want_goose = cfg.get('gooseSub')
        self.want_sv = cfg.get('svSub')

    def handle(self, f, now):
        et = struct.unpack('!H', f[12:14])[0]
        off = 14
        if et == ETH_P_8021Q:
            et = struct.unpack('!H', f[16:18])[0]
            off = 18
        if et == ETH_P_GOOSE and self.want_goose:
            self.on_goose(f, off, now)
        elif et == ETH_P_SV and self.want_sv:
            self.on_sv(f, off, now)

    def on_goose(self, f, off, now):
        appid = struct.unpack('!H', f[off:off + 2])[0]
        info = {}
        for tag, s, e in parse_ber(f, off + 8, len(f)):
            if tag != 0x61:
                continue
            for t2, s2, e2 in parse_ber(f, s, e):
                v = f[s2:e2]
                if t2 == 0x80: info['gocbRef'] = v.decode(errors='replace')
                elif t2 == 0x81: info['tal'] = ber_uint(v)
                elif t2 == 0x82: info['datSet'] = v.decode(errors='replace')
                elif t2 == 0x83: info['goID'] = v.decode(errors='replace')
                elif t2 == 0x85: info['stNum'] = ber_uint(v)
                elif t2 == 0x86: info['sqNum'] = ber_uint(v)
                elif t2 == 0xAB: info['values'] = decode_data(f, s2, e2)
        key = info.get('gocbRef', f'appid {appid}')
        g = self.goose.get(key)
        if g is None:
            g = self.goose[key] = {'gocbRef': key, 'appid': f'0x{appid:04x}', 'src': mac_str(f[6:12]), 'rx': 0,
                                   'events': 0, 'outOfSeq': 0, 'stNum': None, 'sqNum': None, 'lastEvent': None}
        if g['stNum'] is not None:
            if info.get('stNum') != g['stNum']:
                g['events'] += 1
                g['lastEvent'] = now
            elif info.get('sqNum', 0) != (g['sqNum'] or 0) + 1:
                g['outOfSeq'] += 1
        g.update({k: info.get(k) for k in ('stNum', 'sqNum', 'values', 'tal', 'datSet', 'goID')})
        g['rx'] += 1
        g['lastRx'] = now
        g['valid'] = True

    def on_sv(self, f, off, now):
        appid = struct.unpack('!H', f[off:off + 2])[0]
        svid, smp, vals = None, None, []
        for tag, s, e in parse_ber(f, off + 8, len(f)):
            if tag != 0x60:
                continue
            for t2, s2, e2 in parse_ber(f, s, e):
                if t2 != 0xA2:
                    continue
                for t3, s3, e3 in parse_ber(f, s2, e2):
                    for t4, s4, e4 in parse_ber(f, s3, e3):
                        if t4 == 0x80: svid = f[s4:e4].decode(errors='replace')
                        elif t4 == 0x82: smp = ber_uint(f[s4:e4])
                        elif t4 == 0x87:
                            vals = [struct.unpack('!i', f[i:i + 4])[0] for i in range(s4, e4, 8)]
                    break
        key = svid or f'appid {appid}'
        s = self.sv.get(key)
        if s is None:
            s = self.sv[key] = {'svID': key, 'appid': f'0x{appid:04x}', 'src': mac_str(f[6:12]), 'rx': 0, 'lost': 0,
                                'smpCnt': None, 'win': [], 'rate': 0, 'peakI': 0.0}
        if s['smpCnt'] is not None and smp is not None:
            exp = s['smpCnt'] + 1
            if smp != exp and smp != 0:
                s['lost'] += max(0, smp - exp)
        s['smpCnt'] = smp
        s['rx'] += 1
        s['win'].append(now)
        if vals:
            s['peakI'] = max(s['peakI'] * 0.999, max(abs(v) for v in vals[:3]) / 1000.0)
            s['last'] = {'Ia': vals[0] / 1000, 'Ib': vals[1] / 1000, 'Ic': vals[2] / 1000,
                         'Va': vals[4] / 100 if len(vals) > 4 else None}

    def publish(self, now):
        for g in self.goose.values():
            if g.get('tal') and now - g.get('lastRx', 0) > g['tal'] / 1000:
                g['valid'] = False      # TAL expired: publisher lost
            g['age_ms'] = round((now - g.get('lastRx', now)) * 1000)
        for s in self.sv.values():
            s['win'] = [t for t in s['win'] if now - t < 1.0]
            s['rate'] = len(s['win'])
        self.st['gooseSub'] = list(self.goose.values())
        self.st['svSub'] = [{k: v for k, v in s.items() if k != 'win'} for s in self.sv.values()]


# ---------------- Modbus/TCP ----------------
class ModbusServer:
    def __init__(self, c, state):
        self.st = state
        self.port = int(c.get('port', 502))
        self.unit = int(c.get('unit', 1))
        self.hr = [0] * 200
        self.coils = [False] * 64
        self.requests = 0
        self.t0 = time.time()

    def simulate(self):
        t = time.time() - self.t0
        self.hr[0] = int(t) & 0xFFFF                                    # uptime s
        self.hr[1] = int(500 + 100 * math.sin(t / 5)) & 0xFFFF           # e.g. tank level
        self.hr[2] = int(2300 + 30 * math.sin(t / 3)) & 0xFFFF           # e.g. 230.0 V ×10
        self.hr[3] = int(500 + 2 * math.sin(t)) & 0xFFFF                 # 50.0 Hz ×10

    async def client(self, reader, writer):
        try:
            while True:
                hdr = await reader.readexactly(7)
                tid, pid, ln, unit = struct.unpack('!HHHB', hdr)
                pdu = await reader.readexactly(ln - 1)
                self.requests += 1
                self.simulate()
                fc = pdu[0]
                if fc in (3, 4):
                    addr, cnt = struct.unpack('!HH', pdu[1:5])
                    regs = self.hr[addr:addr + cnt]
                    if len(regs) != cnt or cnt == 0 or cnt > 125:
                        resp = bytes([fc | 0x80, 2])
                    else:
                        resp = bytes([fc, 2 * cnt]) + b''.join(struct.pack('!H', r) for r in regs)
                elif fc == 1:
                    addr, cnt = struct.unpack('!HH', pdu[1:5])
                    bits = self.coils[addr:addr + cnt]
                    by = bytearray((cnt + 7) // 8)
                    for i, b in enumerate(bits):
                        if b: by[i // 8] |= 1 << (i % 8)
                    resp = bytes([fc, len(by)]) + bytes(by)
                elif fc == 6:
                    addr, val = struct.unpack('!HH', pdu[1:5])
                    if addr < len(self.hr): self.hr[addr] = val
                    resp = pdu[:5]
                elif fc == 5:
                    addr, val = struct.unpack('!HH', pdu[1:5])
                    if addr < len(self.coils): self.coils[addr] = val == 0xFF00
                    resp = pdu[:5]
                else:
                    resp = bytes([fc | 0x80, 1])
                writer.write(struct.pack('!HHHB', tid, 0, len(resp) + 1, unit) + resp)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()

    async def run(self):
        srv = await asyncio.start_server(self.client, '0.0.0.0', self.port)
        async with srv:
            while True:
                self.simulate()
                self.st['modbusServer'] = {'port': self.port, 'requests': self.requests, 'registers': self.hr[:8],
                                           'coils': self.coils[:8]}
                await asyncio.sleep(0.5)


class ModbusClient:
    def __init__(self, c, state):
        self.st = state
        self.target = c.get('target', '')
        self.port = int(c.get('port', 502))
        self.unit = int(c.get('unit', 1))
        self.addr = int(c.get('address', 0))
        self.count = int(c.get('count', 4))
        self.interval = float(c.get('interval', 1000)) / 1000
        self.ok = self.err = 0
        self.last = None
        self.rtt = None
        self.error = ''

    async def run(self):
        tid = 0
        while True:
            try:
                reader, writer = await asyncio.wait_for(asyncio.open_connection(self.target, self.port), 2)
                self.error = ''
                while True:
                    tid = (tid + 1) & 0xFFFF
                    req = struct.pack('!HHHBBHH', tid, 0, 6, self.unit, 3, self.addr, self.count)
                    t0 = time.time()
                    writer.write(req)
                    await writer.drain()
                    hdr = await asyncio.wait_for(reader.readexactly(7), 2)
                    ln = struct.unpack('!H', hdr[4:6])[0]
                    pdu = await asyncio.wait_for(reader.readexactly(ln - 1), 2)
                    self.rtt = round((time.time() - t0) * 1000, 2)
                    if pdu[0] & 0x80:
                        self.err += 1
                        self.error = f'exception {pdu[1]}'
                    else:
                        self.ok += 1
                        self.last = [struct.unpack('!H', pdu[2 + i * 2:4 + i * 2])[0] for i in range(pdu[1] // 2)]
                    self.publish()
                    await asyncio.sleep(self.interval)
            except Exception as e:       # noqa: BLE001 - report any network error to the UI
                self.err += 1
                self.error = type(e).__name__ + (f': {e}' if str(e) else '')
                self.publish()
                await asyncio.sleep(1)

    def publish(self):
        self.st['modbusClient'] = {'target': f'{self.target}:{self.port}', 'ok': self.ok, 'errors': self.err,
                                   'rtt_ms': self.rtt, 'values': self.last, 'error': self.error}


# ---------------- main loop ----------------
async def main():
    cfg = json.loads(sys.argv[1])
    state_path = sys.argv[2]
    st = {'started': time.time()}
    iface = cfg.get('iface', 'p1')
    port = Port(iface) if any(cfg.get(k) for k in ('gooseSub', 'svSub')) or cfg.get('goosePub') or cfg.get('svPub') else None
    gp = GoosePub(port, cfg['goosePub'], st) if cfg.get('goosePub') else None
    sp = SvPub(port, cfg['svPub'], st) if cfg.get('svPub') else None
    sub = Subscriber(port, cfg, st) if (cfg.get('gooseSub') or cfg.get('svSub')) else None
    loop = asyncio.get_running_loop()
    tasks = []
    if cfg.get('modbusServer'):
        tasks.append(asyncio.create_task(ModbusServer(cfg['modbusServer'], st).run()))
    if cfg.get('modbusClient') and cfg['modbusClient'].get('target'):
        tasks.append(asyncio.create_task(ModbusClient(cfg['modbusClient'], st).run()))
    model = mms_client = None
    if cfg.get('mmsServer'):
        c = cfg['mmsServer']
        ied = c.get('iedName') or cfg.get('name') or 'IED1'
        model = mms.IedModel(mms.sanitize(ied), gp, sp, vendor=c.get('vendor', 'NetworkSim'), model=c.get('model', cfg.get('model', 'Generic IED')))
        tasks.append(asyncio.create_task(mms.MmsServer(c, st, model).run()))
    if cfg.get('mmsClient') and cfg['mmsClient'].get('target'):
        mms_client = mms.MmsClient(cfg['mmsClient'], st)
        tasks.append(asyncio.create_task(mms_client.run()))

    def on_frame():
        now = time.time()
        try:
            while True:
                f = port.sock.recv(4096)
                if sub:
                    sub.handle(f, now)
        except (BlockingIOError, OSError):
            pass

    if sub:
        loop.add_reader(port.sock.fileno(), on_frame)

    def on_cmd():
        line = sys.stdin.readline()
        if not line:
            loop.remove_reader(sys.stdin.fileno())
            return
        try:
            c = json.loads(line)
        except ValueError:
            return
        if c.get('cmd') == 'goose-set' and gp:
            gp.change(int(c['index']), c['value'])
        elif c.get('cmd') == 'goose-toggle' and gp:
            i = int(c['index'])
            if i < len(gp.values):
                v = gp.values[i]
                gp.change(i, (not v) if isinstance(v, bool) else v + 1)
        elif c.get('cmd') == 'sv-fault' and sp:
            sp.fault = bool(c.get('on'))
        elif c.get('cmd') == 'mms-operate' and mms_client:
            mms_client.queue.put_nowait({'ref': c['ref'], 'close': bool(c.get('close'))})
        elif c.get('cmd') == 'breaker' and model:
            model.operate(bool(c.get('close')))

    loop.add_reader(sys.stdin.fileno(), on_cmd)

    last_dump = 0
    while True:
        now = time.time()
        if gp:
            gp.tick(now)
        if sp:
            sp.tick(now)
        if now - last_dump > 0.3:
            if sub:
                sub.publish(now)
            st['time'] = now
            tmp = state_path + '.tmp'
            with open(tmp, 'w') as fh:
                json.dump(st, fh)
            os.replace(tmp, state_path)
            last_dump = now
        await asyncio.sleep(0.001 if sp else 0.002)


if __name__ == '__main__':
    asyncio.run(main())
