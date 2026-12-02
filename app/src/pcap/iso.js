// Dissector for the IEC 61850 MMS stack on TCP 102:
// TPKT (RFC 1006) / COTP (ISO 8073) / Session (ISO 8327) / Presentation (ISO 8823) / ACSE / MMS (ISO 9506).

function ber(b, i, end) {
  if (i >= end) return null;
  let tag = b[i++];
  if ((tag & 0x1f) === 0x1f) { let x; do { x = b[i++]; tag = tag * 256 + x; } while (x & 0x80 && i < end); }
  let len = b[i++];
  if (len & 0x80) { const k = len & 0x7f; len = 0; for (let j = 0; j < k; j++) len = len * 256 + b[i++]; }
  return { tag, start: i, end: Math.min(i + len, end) };
}
function kids(b, s, e) { const out = []; let i = s; while (i < e) { const t = ber(b, i, e); if (!t) break; out.push(t); i = t.end; } return out; }
const str = (b, t) => String.fromCharCode(...b.subarray(t.start, t.end));
const int = (b, t) => { let v = 0; for (let i = t.start; i < t.end; i++) v = v * 256 + b[i]; return v; };

const SERVICES = { 0x80: 'status', 0xa1: 'getNameList', 0x82: 'identify', 0xa4: 'read', 0xa5: 'write', 0xa6: 'getVariableAccessAttributes',
  0xab: 'defineNamedVariableList', 0xac: 'getNamedVariableListAttributes', 0xad: 'deleteNamedVariableList', 0xbf48: 'fileOpen', 0xbf4d: 'fileDirectory' };
const PDUS = { 0xa0: 'confirmed-RequestPDU', 0xa1: 'confirmed-ResponsePDU', 0xa2: 'confirmed-ErrorPDU', 0xa3: 'unconfirmed-PDU', 0xa4: 'rejectPDU',
  0xa8: 'initiate-RequestPDU', 0xa9: 'initiate-ResponsePDU', 0xaa: 'initiate-ErrorPDU', 0x8b: 'conclude-RequestPDU', 0x8c: 'conclude-ResponsePDU' };
const CLASSES = { 0: 'namedVariable', 2: 'namedVariableList', 9: 'domain' };

// collect ObjectName domain/item pairs found under a node
function objectNames(b, t, out = []) {
  for (const k of kids(b, t.start, t.end)) {
    if (k.tag === 0xa1) {
      const c = kids(b, k.start, k.end);
      if (c.length === 2 && c[0].tag === 0x1a && c[1].tag === 0x1a) { out.push(`${str(b, c[0])}/${str(b, c[1])}`); continue; }
    }
    if (k.tag & 0x20 && out.length < 8) objectNames(b, k, out);
  }
  return out;
}

function mmsPdu(b, s, e) {
  const t = ber(b, s, e);
  if (!t) return null;
  const name = PDUS[t.tag] || `MMS PDU 0x${t.tag.toString(16)}`;
  const node = { label: `MMS ${name}`, range: [s, t.end], children: [] };
  let info = name;
  if (t.tag === 0xa0 || t.tag === 0xa1) {
    const [inv, svc] = kids(b, t.start, t.end);
    const id = inv ? int(b, inv) : '?';
    const sname = svc ? (SERVICES[svc.tag] || `service 0x${svc.tag.toString(16)}`) : '?';
    node.children.push({ label: `invokeID: ${id}`, range: [inv.start - 2, inv.end] });
    node.children.push({ label: `${t.tag === 0xa0 ? 'confirmedServiceRequest' : 'confirmedServiceResponse'}: ${sname}`, range: svc ? [svc.start, svc.end] : [s, e] });
    info = `${t.tag === 0xa0 ? 'confirmed-RequestPDU' : 'confirmed-ResponsePDU'} invokeID=${id} ${sname}`;
    if (svc && t.tag === 0xa0) {
      if (svc.tag === 0xa1) {
        const c = kids(b, svc.start, svc.end);
        const cls = c[0] && kids(b, c[0].start, c[0].end)[0];
        const scope = c[1] && kids(b, c[1].start, c[1].end)[0];
        const what = `${CLASSES[cls ? int(b, cls) : -1] || 'object'}${scope && scope.tag === 0x81 ? ` in ${str(b, scope)}` : ' (VMD)'}`;
        info += ` ${what}`;
        node.children.push({ label: `objectClass/scope: ${what}`, range: [svc.start, svc.end] });
      } else {
        const names = objectNames(b, svc);
        if (names.length) {
          info += ` ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''}`;
          names.forEach((n) => node.children.push({ label: `variable: ${n}`, range: [svc.start, svc.end] }));
        }
      }
    }
    if (svc && t.tag === 0xa1 && svc.tag === 0xa5) {
      const r = kids(b, svc.start, svc.end)[0];
      const ok = r && r.tag === 0x81;
      info += ok ? ' success' : ` failure (DataAccessError ${r ? int(b, r) : '?'})`;
    }
  }
  return { node, info };
}

/** Returns { tree:[…], info, proto, fields } or null when the payload is not TPKT. */
export function decodeIso(b, s, e) {
  if (e - s < 7 || b[s] !== 3) return null;
  const tlen = (b[s + 2] << 8) | b[s + 3];
  const tree = [{ label: `TPKT, Version: 3, Length: ${tlen}`, range: [s, s + 4] }];
  const li = b[s + 4]; const code = b[s + 5] & 0xf0;
  const COTP = { 0xe0: 'CR Connect Request', 0xd0: 'CC Connect Confirm', 0xf0: 'DT Data', 0x80: 'DR Disconnect Request', 0xc0: 'DC Disconnect Confirm' };
  tree.push({ label: `ISO 8073/X.224 COTP Connection-Oriented Transport Protocol: ${COTP[code] || `0x${code.toString(16)}`}`, range: [s + 4, s + 5 + li] });
  if (code !== 0xf0) return { tree, info: `COTP ${COTP[code] || ''}`, proto: 'COTP', fields: { cotp: true } };
  const q = s + 5 + li;
  if (q >= e) return { tree, info: 'COTP DT (fragment)', proto: 'COTP', fields: { cotp: true } };
  const si = b[q];
  const SES = { 0x0d: 'CONNECT (CN) SPDU', 0x0e: 'ACCEPT (AC) SPDU', 0x01: 'DATA TRANSFER (DT) SPDU', 0x09: 'FINISH (FN) SPDU', 0x0a: 'DISCONNECT (DN) SPDU', 0x19: 'ABORT (AB) SPDU' };
  tree.push({ label: `ISO 8327-1 OSI Session Protocol: ${SES[si] || `SPDU 0x${si.toString(16)}`}`, range: [q, e] });
  if (si === 0x0d || si === 0x0e) {
    // the presentation/ACSE/MMS initiate is nested in the session user data: find the initiate PDU
    for (let i = q; i < e - 2; i++) {
      if ((b[i] === 0xa8 && si === 0x0d) || (b[i] === 0xa9 && si === 0x0e)) {
        const m = mmsPdu(b, i, e);
        if (m && m.node.range[1] <= e) {
          tree.push({ label: `ISO 8823 OSI Presentation Protocol: ${si === 0x0d ? 'CP-type' : 'CPA-PPDU'}`, range: [q, e] });
          tree.push({ label: `ISO 8650-1 OSI Association Control Service: ${si === 0x0d ? 'aarq' : 'aare'}`, range: [q, e] });
          tree.push(m.node);
          return { tree, info: `${m.info}${si === 0x0d ? ' (association request)' : ' (association accepted)'}`, proto: 'MMS', fields: { mms: true } };
        }
      }
    }
    return { tree, info: SES[si], proto: 'Session', fields: { ses: true } };
  }
  if (si === 0x09 || si === 0x0a || si === 0x19) return { tree, info: `Session ${SES[si]} (release)`, proto: 'MMS', fields: { mms: true } };
  let p = q;
  while (p < e && b[p] === 0x01) p += 2;
  const ud = ber(b, p, e);
  if (!ud || ud.tag !== 0x61) return { tree, info: 'Session data', proto: 'Session', fields: { ses: true } };
  tree.push({ label: 'ISO 8823 OSI Presentation Protocol: fully-encoded-data', range: [p, e] });
  const pdv = kids(b, ud.start, ud.end)[0];
  const pc = pdv && kids(b, pdv.start, pdv.end).find((k) => k.tag === 0xa0);
  if (!pc) return { tree, info: 'Presentation data', proto: 'Pres', fields: { pres: true } };
  const m = mmsPdu(b, pc.start, pc.end);
  if (!m) return { tree, info: 'MMS', proto: 'MMS', fields: { mms: true } };
  tree.push(m.node);
  return { tree, info: m.info, proto: 'MMS', fields: { mms: true } };
}
