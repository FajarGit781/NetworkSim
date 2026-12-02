import Icon from './Icon.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { PcapStream, writePcap } from '../pcap/pcap.js';
import { decode } from '../pcap/decode.js';
import { compileFilter } from '../pcap/filter.js';

const ROW_H = 20;
const MAX_PACKETS = 50000;

/** Wireshark-like live capture of one link end. */
export default function CaptureView({ cap, visible }) {
  const [packets, setPackets] = useState([]);
  const [running, setRunning] = useState(true);
  const [filterText, setFilterText] = useState('');
  const [applied, setApplied] = useState('');
  const [selected, setSelected] = useState(null);
  const [hl, setHl] = useState(null);
  const [autoscroll, setAutoscroll] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const listRef = useRef(null);
  const wsRef = useRef(null);
  const t0 = useRef(null);
  const pending = useRef([]);

  const start = () => {
    const ws = api.ws(`/ws/capture/${cap.linkId}?side=${cap.side}`);
    ws.binaryType = 'arraybuffer';
    let no = packets.length;
    const ps = new PcapStream((p) => {
      if (t0.current === null) t0.current = p.ts;
      no += 1;
      pending.current.push({ ...p, no, rel: p.ts - t0.current, d: decode(p.data) });
    });
    ws.onmessage = (e) => ps.push(e.data);
    ws.onclose = () => setRunning(false);
    wsRef.current = ws;
    setRunning(true);
  };

  useEffect(() => {
    start();
    const timer = setInterval(() => {
      if (!pending.current.length) return;
      const add = pending.current; pending.current = [];
      setPackets((old) => { const n = old.concat(add); return n.length > MAX_PACKETS ? n.slice(-MAX_PACKETS) : n; });
    }, 250);
    return () => { clearInterval(timer); wsRef.current?.close(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cap.linkId, cap.side]);

  const filterFn = useMemo(() => {
    try { return { fn: compileFilter(applied) }; } catch (e) { return { err: e.message }; }
  }, [applied]);
  let filterValid = true;
  try { compileFilter(filterText); } catch { filterValid = false; }

  const shown = useMemo(() => (filterFn.fn ? packets.filter((p) => filterFn.fn(p.d)) : packets), [packets, filterFn]);

  useEffect(() => {
    if (autoscroll && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [shown.length, autoscroll]);

  const stop = () => { wsRef.current?.close(); setRunning(false); };
  const exportPcap = async () => {
    const data = writePcap(shown);
    const name = `${cap.title.replace(/[^a-z0-9]+/gi, '_')}.pcap`;
    if (window.netsim) await window.netsim.saveFile({ defaultPath: name, filters: [{ name: 'pcap', extensions: ['pcap'] }], data });
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([data])); a.download = name; a.click();
    }
  };
  const openWireshark = async () => {
    if (!window.netsim) return exportPcap();
    const r = await window.netsim.openInWireshark({ data: writePcap(shown), name: `netsim_${cap.linkId}_${Date.now()}.pcap` });
    if (r.error) alert(`Could not open Wireshark: ${r.error}\nFile saved at ${r.file}`);
  };

  // virtualized rows
  const viewH = listRef.current?.clientHeight || 300;
  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 10);
  const last = Math.min(shown.length, first + Math.ceil(viewH / ROW_H) + 20);
  const sel = selected != null ? packets.find((p) => p.no === selected) : null;

  return (
    <div className="capture" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="cap-toolbar">
        <button onClick={running ? stop : start} className={running ? 'danger' : ''}>{running ? 'Stop' : 'Start'}</button>
        <button onClick={() => { setPackets([]); setSelected(null); t0.current = null; }}>Clear</button>
        <input
          className={`filter ${filterText ? (filterValid ? 'ok' : 'bad') : ''}`}
          placeholder="Display filter… e.g. hsr && icmp, prp.lan == B, ip.addr == 10.0.0.2, !arp"
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && filterValid && setApplied(filterText)}
        />
        <button onClick={() => filterValid && setApplied(filterText)}>Apply</button>
        <label className="chk"><input type="checkbox" checked={autoscroll} onChange={(e) => setAutoscroll(e.target.checked)} /> Auto-scroll</label>
        <button onClick={exportPcap}>Save .pcap</button>
        <button onClick={openWireshark} title="Open in the installed Wireshark">Open in Wireshark</button>
        <span className="muted">{shown.length}/{packets.length} packets</span>
      </div>
      <div className="cap-head">
        <span style={{ width: 60 }}>No.</span><span style={{ width: 90 }}>Time</span>
        <span style={{ width: 190 }}>Source</span><span style={{ width: 190 }}>Destination</span>
        <span style={{ width: 90 }}>Protocol</span><span style={{ width: 60 }}>Length</span><span style={{ flex: 1 }}>Info</span>
      </div>
      <div className="cap-list" ref={listRef} onScroll={(e) => {
        setScrollTop(e.currentTarget.scrollTop);
        const el = e.currentTarget;
        setAutoscroll(el.scrollHeight - el.scrollTop - el.clientHeight < 30);
      }}>
        <div style={{ height: shown.length * ROW_H, position: 'relative' }}>
          {shown.slice(first, last).map((p, i) => (
            <div key={p.no} className={`cap-row ${p.no === selected ? 'sel' : ''}`}
              style={{ top: (first + i) * ROW_H, background: p.no === selected ? undefined : p.d.color }}
              onClick={() => { setSelected(p.no); setHl(null); }}>
              <span style={{ width: 60 }}>{p.no}</span>
              <span style={{ width: 90 }}>{p.rel.toFixed(6)}</span>
              <span style={{ width: 190 }}>{p.d.src}</span>
              <span style={{ width: 190 }}>{p.d.dst}</span>
              <span style={{ width: 90 }}>{p.d.proto}</span>
              <span style={{ width: 60 }}>{p.data.length}</span>
              <span style={{ flex: 1 }}>{p.d.info}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="cap-bottom">
        <div className="cap-tree">
          {sel ? (
            <>
              <TreeNode node={{ label: `Frame ${sel.no}: ${sel.data.length} bytes on wire, captured on ${cap.title}`, range: [0, sel.data.length] }} onHl={setHl} />
              {sel.d.tree.map((n, i) => <TreeNode key={i} node={n} onHl={setHl} defaultOpen={i >= 1} />)}
            </>
          ) : <div className="muted pad">Select a packet</div>}
        </div>
        <div className="cap-hex">{sel && <HexDump data={sel.data} hl={hl} />}</div>
      </div>
    </div>
  );
}

function TreeNode({ node, onHl, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  const has = node.children?.length;
  return (
    <div className="tn">
      <div className="tn-label" onClick={() => { if (has) setOpen(!open); onHl(node.range); }}>
        <span className="tn-tw">{has ? <Icon name={open ? 'down' : 'right'} size={10} /> : ' '}</span>{node.label}
      </div>
      {open && has && <div className="tn-kids">{node.children.map((c, i) => <TreeNode key={i} node={c} onHl={onHl} />)}</div>}
    </div>
  );
}

function HexDump({ data, hl }) {
  const rows = [];
  for (let o = 0; o < data.length; o += 16) {
    const bytes = []; const chars = [];
    for (let i = o; i < Math.min(o + 16, data.length); i++) {
      const on = hl && i >= hl[0] && i < hl[1];
      bytes.push(<span key={i} className={on ? 'hl' : ''}>{data[i].toString(16).padStart(2, '0')}{i % 16 === 7 ? '  ' : ' '}</span>);
      const c = data[i];
      chars.push(<span key={i} className={on ? 'hl' : ''}>{c >= 32 && c < 127 ? String.fromCharCode(c) : '.'}</span>);
    }
    rows.push(<div key={o}><span className="hex-off">{o.toString(16).padStart(4, '0')}</span>  {bytes}  {chars}</div>);
  }
  return <pre>{rows}</pre>;
}
