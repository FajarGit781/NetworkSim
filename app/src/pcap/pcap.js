// Streaming pcap reader (from the agent's tcpdump -w -) and pcap writer (for export).

export class PcapStream {
  constructor(onPacket) {
    this.buf = new Uint8Array(0);
    this.header = null;
    this.onPacket = onPacket;
  }

  push(chunk) {
    const c = new Uint8Array(chunk);
    const merged = new Uint8Array(this.buf.length + c.length);
    merged.set(this.buf); merged.set(c, this.buf.length);
    this.buf = merged;
    let o = 0;
    const dv = new DataView(this.buf.buffer);
    if (!this.header) {
      if (this.buf.length < 24) return;
      const magic = dv.getUint32(0, true);
      this.le = magic === 0xa1b2c3d4 || magic === 0xa1b23c4d;
      this.nano = magic === 0xa1b23c4d || magic === 0x4d3cb2a1;
      this.header = this.buf.slice(0, 24);
      this.linktype = dv.getUint32(20, this.le);
      o = 24;
    }
    while (this.buf.length - o >= 16) {
      const sec = dv.getUint32(o, this.le);
      const frac = dv.getUint32(o + 4, this.le);
      const incl = dv.getUint32(o + 8, this.le);
      const orig = dv.getUint32(o + 12, this.le);
      if (this.buf.length - o - 16 < incl) break;
      const data = this.buf.slice(o + 16, o + 16 + incl);
      this.onPacket({ ts: sec + frac / (this.nano ? 1e9 : 1e6), sec, usec: this.nano ? Math.floor(frac / 1000) : frac, data, orig });
      o += 16 + incl;
    }
    this.buf = this.buf.slice(o);
  }
}

/** Build a classic little-endian pcap (LINKTYPE_ETHERNET) from packets. */
export function writePcap(packets) {
  const size = 24 + packets.reduce((n, p) => n + 16 + p.data.length, 0);
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0xa1b2c3d4, true);
  dv.setUint16(4, 2, true); dv.setUint16(6, 4, true);
  dv.setUint32(16, 65535, true); dv.setUint32(20, 1, true);
  let o = 24;
  for (const p of packets) {
    dv.setUint32(o, p.sec, true); dv.setUint32(o + 4, p.usec, true);
    dv.setUint32(o + 8, p.data.length, true); dv.setUint32(o + 12, p.orig ?? p.data.length, true);
    out.set(p.data, o + 16);
    o += 16 + p.data.length;
  }
  return out;
}
