"""
IEC 61850-8-1 MMS (ISO 9506) for NetworkSim: server (IED) and client (SCADA / gateway).

Full OSI upper-layer stack over TCP port 102, encoded so Wireshark decodes it:
  RFC 1006 TPKT -> ISO 8073 COTP class 0 -> ISO 8327 Session -> ISO 8823 Presentation
  -> ISO 8650 ACSE (association) -> ISO 9506 MMS

MMS services: Initiate, Conclude, Identify, GetNameList (domains, named variables,
named variable lists), GetVariableAccessAttributes, Read, Write.

IEC 61850 mapping: logical device = MMS domain ("<IED>PROT"), logical node = named
variable ("XCBR1") whose structure holds the functional constraints ("XCBR1$ST$Pos$stVal").
Control: direct operate with normal security by writing CSWI1$CO$Pos$Oper.
"""
import asyncio
import math
import re
import struct
import time

# ============================================================== BER helpers
def blen(n):
    if n < 0x80:
        return bytes([n])
    b = n.to_bytes((n.bit_length() + 7) // 8, 'big')
    return bytes([0x80 | len(b)]) + b


def tlv(tag, value=b''):
    t = tag if isinstance(tag, bytes) else bytes([tag])
    return t + blen(len(value)) + value


def bint(n):
    """Minimal two's-complement INTEGER content."""
    size = max(1, (n + (n < 0)).bit_length() // 8 + 1)
    return n.to_bytes(size, 'big', signed=True)


def buint(n):
    return bint(int(n))


def parse(buf, i=0):
    """-> (tag, constructed, value, next_index). Multi-byte tags are returned as an int of all tag bytes."""
    t0 = buf[i]
    tag = t0
    i += 1
    if t0 & 0x1F == 0x1F:
        while True:
            b = buf[i]
            tag = (tag << 8) | b
            i += 1
            if not b & 0x80:
                break
    ln = buf[i]
    i += 1
    if ln & 0x80:
        k = ln & 0x7F
        ln = int.from_bytes(buf[i:i + k], 'big')
        i += k
    return tag, bool(t0 & 0x20), buf[i:i + ln], i + ln


def items(buf):
    out, i = [], 0
    while i < len(buf):
        tag, _, val, i = parse(buf, i)
        out.append((tag, val))
    return out


def find(buf, tag):
    for t, v in items(buf):
        if t == tag:
            return v
    return None


def sint(b):
    return int.from_bytes(b, 'big', signed=True) if b else 0


def vstr(b):
    return b.decode('latin-1')


# ============================================================== MMS data types
def utc_bytes(t):
    sec = int(t)
    frac = int((t - sec) * (1 << 24)) & 0xFFFFFF
    return struct.pack('!I', sec) + frac.to_bytes(3, 'big') + b'\x0a'   # quality: 10 bits accuracy


DBPOS = {'intermediate': 0x00, 'off': 0x40, 'on': 0x80, 'bad': 0xC0}
DBPOS_R = {v: k for k, v in DBPOS.items()}


class Leaf:
    """A data attribute: MMS type + getter (+ optional setter)."""
    def __init__(self, kind, get, set_=None):
        self.kind, self.get, self.set = kind, get, set_


def enc_data(kind, v):
    if kind == 'bool':
        return tlv(0x83, b'\xff' if v else b'\x00')
    if kind.startswith('int'):
        return tlv(0x85, bint(int(v)))
    if kind.startswith('uint'):
        return tlv(0x86, buint(v))
    if kind == 'float':
        return tlv(0x87, b'\x08' + struct.pack('!f', float(v)))
    if kind.startswith('vstr'):
        return tlv(0x8A, str(v).encode('latin-1', 'replace'))
    if kind.startswith('ostr'):
        return tlv(0x89, bytes(v))
    if kind == 'utc':
        return tlv(0x91, utc_bytes(v))
    if kind == 'quality':                       # 13 bits, 0 = good
        return tlv(0x84, b'\x03' + int(v).to_bytes(2, 'big'))
    if kind == 'dbpos':
        return tlv(0x84, bytes([6, DBPOS.get(v, 0xC0)]))
    if kind == 'check':
        return tlv(0x84, b'\x06\x00')
    raise ValueError(kind)


def enc_type(kind):
    if kind == 'bool':
        return tlv(0x83)
    if kind.startswith('int'):
        return tlv(0x85, bint(int(kind[3:] or 32)))
    if kind.startswith('uint'):
        return tlv(0x86, bint(int(kind[4:] or 32)))
    if kind == 'float':
        return tlv(0xA7, tlv(0x02, b'\x20') + tlv(0x02, b'\x08'))
    if kind.startswith('vstr'):
        return tlv(0x8A, bint(-int(kind[4:] or 255)))
    if kind.startswith('ostr'):
        return tlv(0x89, bint(-int(kind[4:] or 64)))
    if kind == 'utc':
        return tlv(0x91)
    if kind == 'quality':
        return tlv(0x84, bint(13))
    if kind in ('dbpos', 'check'):
        return tlv(0x84, bint(2))
    raise ValueError(kind)


def enc_node(node):
    if isinstance(node, Leaf):
        return enc_data(node.kind, node.get())
    return tlv(0xA2, b''.join(enc_node(c) for c in node.values()))


def enc_node_type(node):
    if isinstance(node, Leaf):
        return enc_type(node.kind)
    comps = b''.join(tlv(0x30, tlv(0x80, k.encode()) + tlv(0xA1, enc_node_type(v))) for k, v in node.items())
    return tlv(0xA2, tlv(0xA1, comps))


def dec_data(buf):
    """Data -> python value (structures/arrays become lists, bit-strings ('bits', unused, bytes))."""
    tag, _, v, _ = parse(buf)
    return dec_val(tag, v)


def dec_val(tag, v):
    if tag in (0xA1, 0xA2):
        return [dec_val(t, x) for t, x in items(v)]
    if tag == 0x83:
        return v != b'\x00'
    if tag == 0x85:
        return sint(v)
    if tag == 0x86:
        return int.from_bytes(v, 'big')
    if tag == 0x87:
        return round(struct.unpack('!f', v[1:5])[0], 4) if len(v) == 5 else struct.unpack('!d', v[1:9])[0]
    if tag in (0x8A, 0x90):
        return vstr(v)
    if tag == 0x89:
        return v.hex()
    if tag == 0x84:
        return ('bits', v[0] if v else 0, v[1:])
    if tag == 0x91:
        return struct.unpack('!I', v[:4])[0] + int.from_bytes(v[4:7], 'big') / (1 << 24)
    return v.hex()


def dec_type(buf):
    """TypeSpecification -> ('struct', [(name, type)]) or leaf kind string."""
    tag, _, v, _ = parse(buf)
    if tag == 0xA2:
        comps = find(v, 0xA1) or b''
        out = []
        for _, c in items(comps):
            name = vstr(find(c, 0x80) or b'')
            out.append((name, dec_type(find(c, 0xA1))))
        return ('struct', out)
    if tag == 0xA1:
        return 'array'
    if tag == 0x84:
        n = sint(v)
        return 'dbpos' if abs(n) == 2 else 'quality' if abs(n) == 13 else 'bits'
    return {0x83: 'bool', 0x85: 'int', 0x86: 'uint', 0xA7: 'float', 0x8A: 'vstr', 0x89: 'ostr', 0x91: 'utc', 0x90: 'vstr'}.get(tag, 'other')


def fmt_leaf(kind, v):
    if isinstance(v, tuple) and v and v[0] == 'bits':
        _, _, b = v
        if kind == 'dbpos':
            return DBPOS_R.get((b[0] if b else 0) & 0xC0, 'bad')
        if kind == 'quality':
            return 'good' if not any(b) else f'0x{b.hex()}'
        return b.hex()
    if kind == 'utc' and isinstance(v, (int, float)):
        return time.strftime('%H:%M:%S', time.gmtime(v)) + f'.{int((v % 1) * 1000):03d}Z'
    return v


def flatten(typ, val, prefix, out):
    if isinstance(typ, tuple) and typ[0] == 'struct':
        if not isinstance(val, list):
            return
        for (name, t), x in zip(typ[1], val):
            flatten(t, x, f'{prefix}.{name}' if prefix else name, out)
    else:
        out[prefix] = fmt_leaf(typ, val)


# ============================================================== OSI upper layers
ACSE_OID = bytes.fromhex('52010001')        # 2.2.1.0.1
BER_OID = bytes.fromhex('5101')             # 2.1.1
MMS_AS_OID = bytes.fromhex('28ca220201')    # 1.0.9506.2.1 (MMS abstract syntax)
MMS_AC_OID = bytes.fromhex('28ca220203')    # 1.0.9506.2.3 (MMS application context)
CTX_ACSE, CTX_MMS = 1, 3

INIT_DETAIL = (tlv(0x80, b'\x01') + tlv(0x81, bytes.fromhex('05f100')) +
               tlv(0x82, bytes.fromhex('03ee1c00000408000079ef18')))


def tpkt(payload):
    return struct.pack('!BBH', 3, 0, len(payload) + 4) + payload


def cotp_dt(payload):
    return b'\x02\xf0\x80' + payload


def session_params(params):
    out = b''
    for pi, val in params:
        out += bytes([pi]) + (bytes([len(val)]) if len(val) < 255 else b'\xff' + struct.pack('!H', len(val))) + val
    return out


def spdu(si, params):
    body = session_params(params)
    return bytes([si]) + (bytes([len(body)]) if len(body) < 255 else b'\xff' + struct.pack('!H', len(body))) + body


def parse_spdu(buf, i=0):
    """-> (si, {pi: value}, next)"""
    si = buf[i]
    ln = buf[i + 1]
    j = i + 2
    if ln == 0xFF:
        ln = struct.unpack('!H', buf[j:j + 2])[0]
        j += 2
    end = j + ln
    params = {}
    while j < end:
        pi = buf[j]
        pl = buf[j + 1]
        j += 2
        if pl == 0xFF:
            pl = struct.unpack('!H', buf[j:j + 2])[0]
            j += 2
        params[pi] = buf[j:j + pl]
        j += pl
    return si, params, end


def pres_data(ctx, pdu):
    return tlv(0x61, tlv(0x30, tlv(0x02, bytes([ctx])) + tlv(0xA0, pdu)))


def session_data(ppdu):
    return b'\x01\x00\x01\x00' + ppdu          # Give-Tokens + Data-Transfer, then user data


def acse_external(mms):
    return tlv(0xBE, tlv(0x28, tlv(0x02, bytes([CTX_MMS])) + tlv(0xA0, mms)))


def unwrap_pres_user_data(ppdu):
    """fully-encoded-data [APPLICATION 1] -> (context id, single-ASN1-type contents)."""
    pdv = find(find_tlv(ppdu, 0x61), 0x30)
    return sint(find(pdv, 0x02) or b'\x00'), find(pdv, 0xA0)


def find_tlv(buf, tag):
    t, _, v, _ = parse(buf)
    return v if t == tag else None


async def read_tpkt(reader):
    hdr = await reader.readexactly(4)
    if hdr[0] != 3:
        raise ConnectionError('not a TPKT')
    ln = struct.unpack('!H', hdr[2:4])[0]
    return await reader.readexactly(ln - 4)


async def read_cotp_data(reader):
    """Reassembled COTP DT payload; returns (kind, payload) kind in CR, CC, DT, DR."""
    buf = b''
    while True:
        p = await read_tpkt(reader)
        li, code = p[0], p[1] & 0xF0
        if code == 0xE0:
            return 'CR', p
        if code == 0xD0:
            return 'CC', p
        if code in (0x80, 0xC0):
            return 'DR', p
        if code == 0xF0:
            buf += p[1 + li:]
            if p[2] & 0x80:
                return 'DT', buf


# ============================================================== IEC 61850 data model
def sanitize(name):
    s = re.sub(r'[^A-Za-z0-9]', '', name or '') or 'IED1'
    return ('IED' + s if s[0].isdigit() else s)[:32]


class IedModel:
    """IEC 61850 model of a protection/control IED with live values."""

    def __init__(self, ied, goose=None, sv=None, vendor='NetworkSim', model='Generic IED'):
        self.ied, self.gp, self.sv = ied, goose, sv
        self.vendor, self.model_name = vendor, model
        self.t0 = time.time()
        self._pos, self._pos_t = 'on', time.time()
        self._trip, self._trip_t = False, time.time()
        self.ctl_num = 0
        self.last_oper = None
        q = Leaf('quality', lambda: 0)
        now = lambda: time.time()   # noqa: E731

        def st(get, kind='bool', t=now):
            return {'stVal': Leaf(kind, get), 'q': q, 't': Leaf('utc', t)}

        def mag(get):
            return {'mag': {'f': Leaf('float', get)}, 'q': q, 't': Leaf('utc', now)}

        def cmv(get):
            return {'cVal': {'mag': {'f': Leaf('float', get)}}, 'q': q, 't': Leaf('utc', now)}

        def lln0():
            return {'ST': {'Mod': st(lambda: 1, 'int8'), 'Beh': st(lambda: 1, 'int8'), 'Health': st(lambda: 1, 'int8')},
                    'DC': {'NamPlt': {'vendor': Leaf('vstr255', lambda: self.vendor), 'swRev': Leaf('vstr255', lambda: '1.0'),
                                      'd': Leaf('vstr255', lambda: self.model_name), 'configRev': Leaf('vstr255', lambda: '1')}}}

        oper = {'ctlVal': Leaf('bool', lambda: self._pos == 'on'),
                'origin': {'orCat': Leaf('int8', lambda: 0), 'orIdent': Leaf('ostr64', lambda: b'')},
                'ctlNum': Leaf('uint8', lambda: self.ctl_num), 'T': Leaf('utc', now),
                'Test': Leaf('bool', lambda: False), 'Check': Leaf('check', lambda: 0)}
        pos = lambda: self.pos()    # noqa: E731
        self.domains = {
            f'{ied}LD0': {
                'LLN0': lln0(),
                'LPHD1': {'ST': {'PhyHealth': st(lambda: 1, 'int8'), 'Proxy': st(lambda: False)},
                          'DC': {'PhyNam': {'vendor': Leaf('vstr255', lambda: self.vendor), 'model': Leaf('vstr255', lambda: self.model_name),
                                            'serNum': Leaf('vstr255', lambda: f'NS-{ied}')}}},
            },
            f'{ied}PROT': {
                'LLN0': lln0(),
                'PTRC1': {'ST': {'Tr': {'general': Leaf('bool', self.trip), 'q': q, 't': Leaf('utc', lambda: self._trip_t)},
                                 'Op': {'general': Leaf('bool', self.trip), 'q': q, 't': Leaf('utc', lambda: self._trip_t)}}},
                'XCBR1': {'ST': {'Pos': st(pos, 'dbpos', lambda: self._pos_t),
                                 'BlkOpn': st(lambda: False), 'BlkCls': st(lambda: False),
                                 'OpCnt': st(lambda: self.ctl_num, 'int32')},
                          'CF': {'Pos': {'ctlModel': Leaf('int8', lambda: 0)}}},
                'CSWI1': {'ST': {'Pos': st(pos, 'dbpos', lambda: self._pos_t)},
                          'CO': {'Pos': {'Oper': oper}},
                          'CF': {'Pos': {'ctlModel': Leaf('int8', lambda: 1)}}},   # direct-with-normal-security
            },
            f'{ied}MEAS': {
                'LLN0': lln0(),
                'MMXU1': {'MX': {
                    'TotW': mag(lambda: self.meas()['P']), 'TotVAr': mag(lambda: self.meas()['Q']), 'Hz': mag(lambda: self.meas()['f']),
                    'PhV': {'phsA': cmv(lambda: self.meas()['U'][0]), 'phsB': cmv(lambda: self.meas()['U'][1]), 'phsC': cmv(lambda: self.meas()['U'][2])},
                    'A': {'phsA': cmv(lambda: self.meas()['I'][0]), 'phsB': cmv(lambda: self.meas()['I'][1]), 'phsC': cmv(lambda: self.meas()['I'][2])},
                }},
                'GGIO1': {'ST': {'Ind1': st(lambda: self.pos() == 'on'), 'Ind2': st(self.trip), 'Ind3': st(lambda: False), 'Ind4': st(lambda: False)}},
            },
        }

    # ---- live values (linked to the GOOSE publisher / SV publisher when present)
    def _goose_idx(self, word):
        if not self.gp:
            return None
        for i, n in enumerate(self.gp.names):
            if word in n and isinstance(self.gp.values[i], bool):
                return i
        return None

    def pos(self):
        io, ic = self._goose_idx('open'), self._goose_idx('closed')
        if io is not None and ic is not None:
            o, c = self.gp.values[io], self.gp.values[ic]
            return 'on' if c and not o else 'off' if o and not c else 'intermediate' if not o and not c else 'bad'
        return self._pos

    def trip(self):
        it = self._goose_idx('Tr')
        return bool(self.gp.values[it]) if it is not None else self._trip

    def operate(self, close):
        target = 'on' if close else 'off'
        self.ctl_num = (self.ctl_num + 1) & 0xFF
        self.last_oper = {'ctlVal': close, 'time': time.time()}
        if self.pos() == target:
            return
        self._pos, self._pos_t = target, time.time()
        io, ic = self._goose_idx('open'), self._goose_idx('closed')
        if io is not None and ic is not None:
            self.gp.change_many({io: not close, ic: close})

    def meas(self):
        t = time.time() - self.t0
        closed = self.pos() == 'on'
        f = 50.0 + 0.02 * math.sin(t / 7)
        if self.sv:
            u_n, i_n, f = self.sv.amp_u, self.sv.amp_i, self.sv.freq
            fault = getattr(self.sv, 'fault', False)
        else:
            u_n, i_n, fault = 66000.0, 100.0, False
        k = 1 + 0.01 * math.sin(t / 3)
        U = [round(u_n * k * (0.6 if fault and i == 0 else 1) / 1000, 3) for i in range(3)]          # kV
        I = [round((i_n * k * (10 if fault and i == 0 else 1)) if closed else 0.0, 2) for i in range(3)]  # A
        P = round(sum(u * 1000 * i for u, i in zip(U, I)) * 0.95 / 1e6, 3)                             # MW
        return {'U': U, 'I': I, 'f': round(f, 3), 'P': P, 'Q': round(P * 0.33, 3)}

    # ---- name space
    def lookup(self, domain, item):
        node = self.domains.get(domain)
        if node is None:
            return None
        for part in item.split('$'):
            if not isinstance(node, dict) or part not in node:
                return None
            node = node[part]
        return node

    def names(self, domain):
        out = []

        def walk(node, prefix):
            for k, v in node.items():
                p = f'{prefix}${k}' if prefix else k
                out.append(p)
                if isinstance(v, dict):
                    walk(v, p)
        walk(self.domains.get(domain, {}), '')
        return out


# ============================================================== server
class MmsServer:
    def __init__(self, c, state, model):
        self.st, self.model = state, model
        self.port = int(c.get('port', 102))
        self.requests = 0
        self.assoc = 0
        self.clients = {}
        self.log = []

    def event(self, msg):
        self.log = (self.log + [f"{time.strftime('%H:%M:%S')} {msg}"])[-8:]

    def publish(self):
        m = self.model
        self.st['mmsServer'] = {
            'port': self.port, 'ied': m.ied, 'domains': list(m.domains), 'requests': self.requests,
            'associations': self.assoc, 'clients': list(self.clients.values()),
            'breaker': m.pos(), 'trip': m.trip(), 'meas': m.meas(), 'log': self.log,
        }

    async def client(self, reader, writer):
        peer = writer.get_extra_info('peername')
        who = f'{peer[0]}:{peer[1]}' if peer else '?'
        try:
            kind, p = await read_cotp_data(reader)
            if kind != 'CR':
                return
            src_ref = p[4:6]
            params = p[7:1 + p[0]]
            writer.write(tpkt(bytes([6 + len(params), 0xD0]) + src_ref + b'\x00\x01\x00' + params))
            await writer.drain()
            # session CONNECT carrying presentation CP / ACSE AARQ / MMS initiate
            kind, data = await read_cotp_data(reader)
            si, sparams, _ = parse_spdu(data)
            if si != 0x0D:
                return
            cp = sparams.get(0xC1) or sparams.get(0xC2)
            normal = find(find_tlv(cp, 0x31), 0xA2)
            ctx, aarq = unwrap_pres_user_data(find_tlv_raw(normal, 0x61))
            aarq_body = find_tlv(aarq, 0x60)
            ext = find(find(aarq_body, 0xBE), 0x28)
            init_req = find(ext, 0xA0)
            nest = sint(find(find_tlv(init_req, 0xA8), 0x83) or b'\x0a')
            init_resp = tlv(0xA9, tlv(0x80, bint(65000)) + tlv(0x81, b'\x05') + tlv(0x82, b'\x05') +
                            tlv(0x83, bint(min(nest, 10))) + tlv(0xA4, INIT_DETAIL))
            aare = tlv(0x61, tlv(0xA1, tlv(0x06, MMS_AC_OID)) + tlv(0xA2, tlv(0x02, b'\x00')) +
                       tlv(0xA3, tlv(0xA1, tlv(0x02, b'\x00'))) + acse_external(init_resp))
            cpa = tlv(0x31, tlv(0xA0, tlv(0x80, b'\x01')) + tlv(0xA2,
                      tlv(0x83, b'\x00\x00\x00\x01') +
                      tlv(0xA5, tlv(0x30, tlv(0x80, b'\x00') + tlv(0x81, BER_OID)) * 2) +
                      pres_data(CTX_ACSE, aare)))
            ac = spdu(0x0E, [(0x05, bytes.fromhex('130100160102')), (0x14, b'\x00\x02'), (0xC1, cpa)])
            writer.write(tpkt(cotp_dt(ac)))
            await writer.drain()
            self.assoc += 1
            self.clients[who] = {'peer': who, 'since': time.time(), 'requests': 0}
            self.event(f'association from {who}')
            while True:
                kind, data = await read_cotp_data(reader)
                if kind == 'DR':
                    break
                si = data[0]
                if si in (0x09, 0x19):                       # FINISH / ABORT
                    writer.write(tpkt(cotp_dt(spdu(0x0A, [(0xC1, pres_data(CTX_ACSE, tlv(0x63, tlv(0x80, b'\x00'))))]))))
                    await writer.drain()
                    break
                i = 0
                while i < len(data) and data[i] in (0x01,):  # skip Give-Tokens / Data-Transfer SPDUs
                    i += 2
                _, pdu = unwrap_pres_user_data(data[i:])
                resp = self.handle(pdu, who)
                if resp is not None:
                    writer.write(tpkt(cotp_dt(session_data(pres_data(CTX_MMS, resp)))))
                    await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError, IndexError, TypeError, ValueError, struct.error):
            pass
        finally:
            if who in self.clients:
                self.clients.pop(who)
                self.event(f'{who} disconnected')
            writer.close()

    def handle(self, pdu, who):
        tag, _, body, _ = parse(pdu)
        if tag == 0x8B:                                     # conclude-Request
            return tlv(0x8C)
        if tag != 0xA0:
            return None
        self.requests += 1
        if who in self.clients:
            self.clients[who]['requests'] += 1
        el = items(body)
        inv = el[0][1]
        stag, sval = el[1]
        try:
            res = self.service(stag, sval, who)
        except Exception:                                   # noqa: BLE001 - map to a reject
            res = None
        if res is None:   # reject: unrecognized service
            return tlv(0xA4, tlv(0x80, inv) + tlv(0x81, b'\x01'))
        return tlv(0xA1, tlv(0x02, inv) + res)

    def obj_name(self, name):
        """ObjectName -> (domain, item)."""
        t, _, v, _ = parse(name)
        if t == 0xA1:
            el = items(v)
            return vstr(el[0][1]), vstr(el[1][1])
        return None, vstr(v)

    def var_list(self, vas):
        out = []
        for _, seq in items(find(vas, 0xA0) or b''):
            name = find(seq, 0xA0)
            out.append(self.obj_name(name) if name else (None, None))
        return out

    def service(self, tag, val, who):
        m = self.model
        if tag == 0x82:                                     # identify
            return tlv(0xA2, tlv(0x80, m.vendor.encode()) + tlv(0x81, m.model_name.encode()) + tlv(0x82, b'1.0'))
        if tag == 0xA1:                                     # getNameList
            cls = sint(find(find(val, 0xA0), 0x80) or b'\x00')
            scope = items(find(val, 0xA1))[0]
            after = find(val, 0x82)
            if cls == 9:
                names = list(m.domains)
            elif cls == 0 and scope[0] == 0x81:
                names = m.names(vstr(scope[1]))
            else:
                names = []
            if after is not None:
                a = vstr(after)
                names = names[names.index(a) + 1:] if a in names else []
            chunk, more = names[:150], len(names) > 150
            return tlv(0xA1, tlv(0xA0, b''.join(tlv(0x1A, n.encode()) for n in chunk)) + tlv(0x81, b'\xff' if more else b'\x00'))
        if tag == 0xA6:                                     # getVariableAccessAttributes
            d, it = self.obj_name(find(val, 0xA0))
            node = m.lookup(d, it) if d else None
            if node is None:
                return None
            return tlv(0xA6, tlv(0x80, b'\x00') + tlv(0xA2, enc_node_type(node)))
        if tag == 0xA4:                                     # read
            results = []
            for d, it in self.var_list(find(val, 0xA1)):
                node = m.lookup(d, it) if d else None
                results.append(enc_node(node) if node is not None else tlv(0x80, b'\x0a'))   # object-non-existent
            return tlv(0xA4, tlv(0xA1, b''.join(results)))
        if tag == 0xA5:                                     # write
            names = self.var_list(val)
            parts = items(val)                          # [0] listOfVariable, then [0] listOfData
            datas = [tlv(t, v) for t, v in items(parts[1][1])] if len(parts) > 1 else []
            out = b''
            for (d, it), data in zip(names, datas):
                out += self.write(d, it, data, who)
            return tlv(0xA5, out)
        if tag == 0xAC:                                     # getNamedVariableListAttributes
            return None
        return None

    def write(self, d, it, data, who):
        m = self.model
        node = m.lookup(d, it) if d else None
        if node is None:
            return tlv(0x80, b'\x0a')                       # object-non-existent
        if it.endswith('$CO$Pos$Oper') and it.startswith('CSWI'):
            v = dec_data(data)
            if not isinstance(v, list) or not v or not isinstance(v[0], bool):
                return tlv(0x80, b'\x07')                   # type-inconsistent
            m.operate(v[0])
            self.event(f'{who} operate {d}/{it.split("$")[0]} -> {"close" if v[0] else "open"}')
            return tlv(0x81)
        return tlv(0x80, b'\x03')                           # object-access-denied

    async def run(self):
        srv = await asyncio.start_server(self.client, '0.0.0.0', self.port)
        async with srv:
            while True:
                self.publish()
                await asyncio.sleep(0.5)


def find_tlv_raw(buf, tag):
    """Return the full TLV (header included) with `tag` among the children of buf."""
    i = 0
    while i < len(buf):
        start = i
        t, _, _, i = parse(buf, i)
        if t == tag:
            return buf[start:i]
    return None


# ============================================================== client
class MmsClient:
    def __init__(self, c, state):
        self.st = state
        self.target = c.get('target', '')
        self.port = int(c.get('port', 102))
        self.interval = float(c.get('interval', 1000)) / 1000
        self.inv = 0
        self.ok = self.err = 0
        self.rtt = None
        self.error = ''
        self.ident = None
        self.domains = []
        self.lns = {}          # domain -> [LN names]
        self.types = {}        # (domain, ln) -> type
        self.values = {}
        self.queue = asyncio.Queue()
        self.last_cmd = ''

    def publish(self):
        self.st['mmsClient'] = {'target': f'{self.target}:{self.port}', 'ok': self.ok, 'errors': self.err, 'rtt_ms': self.rtt,
                                'error': self.error, 'identify': self.ident, 'domains': self.domains,
                                'model': {d: ls for d, ls in self.lns.items()}, 'values': self.values, 'lastCmd': self.last_cmd}

    async def request(self, reader, writer, service):
        self.inv = (self.inv + 1) & 0x7FFFFFFF
        pdu = tlv(0xA0, tlv(0x02, bint(self.inv)) + service)
        t0 = time.time()
        writer.write(tpkt(cotp_dt(session_data(pres_data(CTX_MMS, pdu)))))
        await writer.drain()
        kind, data = await asyncio.wait_for(read_cotp_data(reader), 3)
        if kind != 'DT':
            raise ConnectionError('connection released')
        i = 0
        while i < len(data) and data[i] == 0x01:
            i += 2
        _, resp = unwrap_pres_user_data(data[i:])
        self.rtt = round((time.time() - t0) * 1000, 2)
        tag, _, body, _ = parse(resp)
        if tag != 0xA1:
            raise RuntimeError('MMS reject/error' if tag in (0xA2, 0xA4) else f'unexpected PDU 0x{tag:x}')
        return items(body)[1]

    async def associate(self):
        reader, writer = await asyncio.wait_for(asyncio.open_connection(self.target, self.port), 3)
        cr_params = bytes.fromhex('c1020001c2020001c0010a')
        writer.write(tpkt(bytes([6 + len(cr_params), 0xE0]) + b'\x00\x00\x00\x01\x00' + cr_params))
        await writer.drain()
        kind, _ = await asyncio.wait_for(read_cotp_data(reader), 3)
        if kind != 'CC':
            raise ConnectionError('COTP connection refused')
        init = tlv(0xA8, tlv(0x80, bint(65000)) + tlv(0x81, b'\x05') + tlv(0x82, b'\x05') + tlv(0x83, b'\x0a') + tlv(0xA4, INIT_DETAIL))
        aarq = tlv(0x60, tlv(0xA1, tlv(0x06, MMS_AC_OID)) + acse_external(init))
        ctxlist = (tlv(0x30, tlv(0x02, bytes([CTX_ACSE])) + tlv(0x06, ACSE_OID) + tlv(0x30, tlv(0x06, BER_OID))) +
                   tlv(0x30, tlv(0x02, bytes([CTX_MMS])) + tlv(0x06, MMS_AS_OID) + tlv(0x30, tlv(0x06, BER_OID))))
        cp = tlv(0x31, tlv(0xA0, tlv(0x80, b'\x01')) + tlv(0xA2, tlv(0x81, b'\x00\x00\x00\x01') + tlv(0x82, b'\x00\x00\x00\x01') +
                                                         tlv(0xA4, ctxlist) + pres_data(CTX_ACSE, aarq)))
        cn = spdu(0x0D, [(0x05, bytes.fromhex('130100160102')), (0x14, b'\x00\x02'), (0x33, b'\x00\x01'), (0x34, b'\x00\x01'), (0xC1, cp)])
        writer.write(tpkt(cotp_dt(cn)))
        await writer.drain()
        kind, data = await asyncio.wait_for(read_cotp_data(reader), 3)
        si, sp, _ = parse_spdu(data)
        if si != 0x0E:
            raise ConnectionError('session refused')
        normal = find(find_tlv(sp[0xC1], 0x31), 0xA2)
        _, aare = unwrap_pres_user_data(find_tlv_raw(normal, 0x61))
        result = sint(find(find(find_tlv(aare, 0x61), 0xA2), 0x02) or b'\x01')
        if result != 0:
            raise ConnectionError('association rejected')
        return reader, writer

    async def browse(self, reader, writer):
        _, v = await self.request(reader, writer, tlv(0x82))
        el = dict(items(v))
        self.ident = {'vendor': vstr(el.get(0x80, b'')), 'model': vstr(el.get(0x81, b'')), 'revision': vstr(el.get(0x82, b''))}
        _, v = await self.request(reader, writer, tlv(0xA1, tlv(0xA0, tlv(0x80, b'\x09')) + tlv(0xA1, tlv(0x80))))
        self.domains = [vstr(x) for _, x in items(find(v, 0xA0))]
        for d in self.domains:
            names, after = [], None
            while True:
                req = tlv(0xA0, tlv(0x80, b'\x00')) + tlv(0xA1, tlv(0x81, d.encode()))
                if after:
                    req += tlv(0x82, after.encode())
                _, v = await self.request(reader, writer, tlv(0xA1, req))
                chunk = [vstr(x) for _, x in items(find(v, 0xA0))]
                names += chunk
                if find(v, 0x81) in (None, b'\x00') or not chunk:
                    break
                after = chunk[-1]
            self.lns[d] = [n for n in names if '$' not in n]
            for ln in self.lns[d]:
                _, v = await self.request(reader, writer, tlv(0xA6, tlv(0xA0, tlv(0xA1, tlv(0x1A, d.encode()) + tlv(0x1A, ln.encode())))))
                self.types[(d, ln)] = dec_type(find(v, 0xA2))

    async def poll(self, reader, writer):
        refs = [(d, ln) for d in self.domains for ln in self.lns.get(d, []) if ln != 'LLN0']
        if not refs:
            return
        spec = b''.join(tlv(0x30, tlv(0xA0, tlv(0xA1, tlv(0x1A, d.encode()) + tlv(0x1A, ln.encode())))) for d, ln in refs)
        _, v = await self.request(reader, writer, tlv(0xA4, tlv(0xA1, tlv(0xA0, spec))))
        results = items(find(v, 0xA1))
        vals = {}
        for (d, ln), (t, x) in zip(refs, results):
            if t == 0x80:
                continue
            flat = {}
            flatten(self.types.get((d, ln)), dec_val(t, x), '', flat)
            for k, val in flat.items():
                fc = k.split('.')[0]
                leaf = k.rsplit('.', 1)[-1]
                if fc in ('ST', 'MX') and leaf not in ('q', 't'):
                    vals[f'{d}/{ln}.{k}'] = val
        self.values = vals

    async def operate(self, reader, writer, ref, close):
        d, ln = ref.split('/', 1)
        oper = tlv(0xA2, enc_data('bool', close) + tlv(0xA2, enc_data('int8', 3) + enc_data('ostr64', b'NetworkSim')) +
                   enc_data('uint8', 1) + enc_data('utc', time.time()) + enc_data('bool', False) + enc_data('check', 0))
        item = f'{ln}$CO$Pos$Oper'
        req = tlv(0xA5, tlv(0xA0, tlv(0x30, tlv(0xA0, tlv(0xA1, tlv(0x1A, d.encode()) + tlv(0x1A, item.encode()))))) + tlv(0xA0, oper))
        _, v = await self.request(reader, writer, req)
        t, _, x, _ = parse(v)
        self.last_cmd = f"{'close' if close else 'open'} {ref}: " + ('success' if t == 0x81 else f'failure (DataAccessError {sint(x)})')

    async def run(self):
        while True:
            writer = None
            try:
                reader, writer = await self.associate()
                self.error = ''
                await self.browse(reader, writer)
                while True:
                    try:
                        cmd = self.queue.get_nowait()
                        await self.operate(reader, writer, cmd['ref'], bool(cmd['close']))
                    except asyncio.QueueEmpty:
                        pass
                    await self.poll(reader, writer)
                    self.ok += 1
                    self.publish()
                    try:
                        cmd = await asyncio.wait_for(self.queue.get(), self.interval)
                        self.queue.put_nowait(cmd)
                    except asyncio.TimeoutError:
                        pass
            except Exception as e:                          # noqa: BLE001 - surface any failure in the UI
                self.err += 1
                self.error = type(e).__name__ + (f': {e}' if str(e) else '')
                self.publish()
                if writer:
                    writer.close()
                await asyncio.sleep(2)
