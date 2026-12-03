import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position,
  ConnectionMode, useReactFlow, useInternalNode, BaseEdge, EdgeLabelRenderer,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, initApi } from './api.js';
import { EXAMPLES } from './examples.js';
import { portsFor, withTemplate } from './ports.js';
import { validate } from './validate.js';
import ProblemsView from './components/ProblemsView.jsx';
import { DeviceIcon } from './components/icons.jsx';
import Icon from './components/Icon.jsx';
import Inspector from './components/Inspector.jsx';
import Terminal from './components/Terminal.jsx';
import CaptureView from './components/CaptureView.jsx';

const EMPTY = { nodes: [], links: [] };
const TAG_CLASS = { DANP: 'c-prp', PRP: 'c-prp', DANH: 'c-hsr', HSR: 'c-hsr', MRP: 'c-mrp', RSTP: 'c-mrp', PTP: 'c-ptp', GOOSE: 'c-goose', SV: 'c-sv', Modbus: 'c-modbus', MMS: 'c-mms', Router: 'c-router' };
const VENDOR_LABEL = { generic: 'Generic', iec61850: 'Substation (IEC 61850)', hirschmann: 'Hirschmann-style', modicon: 'Modicon-style' };

// ---------- canvas pieces ----------
function DeviceNode({ data, selected }) {
  const cut = data.state === 'stopped';
  return (
    <div className={`dev ${selected ? 'sel' : ''} ${cut ? 'stopped' : 'live'} role-${data.role} ${data.problem ? `has-${data.problem.sev}` : ''}`}>
      <span className={`dev-dot ${cut ? '' : 'on'}`} />
      {data.problem && <span className={`dev-prob sev-${data.problem.sev}`} title={data.problem.text}>{data.problem.count}</span>}
      <div className="dev-top">
        <div className={`dev-icon role-${data.role}`}><DeviceIcon kind={data.icon} size={30} /></div>
        <div className="dev-txt">
          <div className="dev-name">{data.name}</div>
          <div className="dev-ip">{data.ip || <span className="muted">no IP</span>}</div>
        </div>
      </div>
      {data.tags?.length > 0 && <div className="chips">{data.tags.map((t) => <span key={t} className={`chip ${TAG_CLASS[t.split(' ')[0]] || ''}`}>{t}</span>)}</div>}
      <Handle type="source" position={Position.Bottom} id="h" className="dev-handle" />
    </div>
  );
}

function box(n) {
  const w = n.measured?.width ?? 158; const h = n.measured?.height ?? 70;
  return { x: n.internals.positionAbsolute.x + w / 2, y: n.internals.positionAbsolute.y + h / 2, hw: w / 2, hh: h / 2 };
}
// point where the segment from the centre of `r` towards (dx,dy) leaves the card (+ gap px)
function edgeOf(r, dx, dy, gap = 0) {
  const len = Math.hypot(dx, dy) || 1;
  const t = Math.min(dx ? r.hw / Math.abs(dx) : Infinity, dy ? r.hh / Math.abs(dy) : Infinity);
  return { x: r.x + dx * t + (dx / len) * gap, y: r.y + dy * t + (dy / len) * gap };
}

function CableEdge({ id, source, target, data, selected }) {
  const s = useInternalNode(source); const t = useInternalNode(target);
  if (!s || !t) return null;
  const A = box(s); const B = box(t);
  let dx = B.x - A.x; let dy = B.y - A.y;
  // several cables between the same two devices: spread them side by side instead of stacking
  if (data.par?.n > 1) {
    const len = Math.hypot(dx, dy) || 1;
    const flip = source < target ? 1 : -1;   // same side order whichever end the cable starts at
    const nx = (-dy / len) * flip; const ny = (dx / len) * flip;
    const room = Math.min(A.hw, A.hh, B.hw, B.hh) * 1.4;
    const gap = Math.min(24, room / (data.par.n - 1));
    const off = (data.par.i - (data.par.n - 1) / 2) * gap;
    A.x += nx * off; A.y += ny * off; B.x += nx * off; B.y += ny * off;
    dx = B.x - A.x; dy = B.y - A.y;
  }
  const a = edgeOf(A, dx, dy); const b = edgeOf(B, -dx, -dy);
  const path = `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
  const pa = edgeOf(A, dx, dy, 16); const pb = edgeOf(B, -dx, -dy, 16);
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const color = data.problem === 'error' || data.problem === 'critical' ? '#a35a5a' : data.problem === 'warning' || data.problem === 'major' ? '#a8874f' : !data.running ? '#4a5563' : data.up ? (data.lan === 'A' ? '#6b8fb3' : data.lan === 'B' ? '#b38a62' : '#6f9a80') : '#a35a5a';
  return (
    <>
      <BaseEdge id={id} path={path} className={data.running && !data.up ? 'edge-cut' : ''}
        style={{ stroke: color, strokeWidth: selected ? 3.5 : 2, strokeDasharray: data.up ? undefined : '6 5', transition: 'stroke .3s, stroke-width .15s' }} />
      {data.running && data.up && <path d={path} className="edge-flow" />}
      <EdgeLabelRenderer>
        <div className="port-label" style={{ transform: `translate(-50%,-50%) translate(${pa.x}px,${pa.y}px)` }}>{data.pa}</div>
        <div className="port-label" style={{ transform: `translate(-50%,-50%) translate(${pb.x}px,${pb.y}px)` }}>{data.pb}</div>
        {!data.up && <div className="cut-label" style={{ transform: `translate(-50%,-50%) translate(${mid.x}px,${mid.y}px)` }}><Icon name="cut" size={13} /></div>}
        {data.capturing && <div className="cap-label" style={{ transform: `translate(-50%,-50%) translate(${mid.x}px,${mid.y - 14}px)` }}><Icon name="capture" size={13} /></div>}
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { device: DeviceNode };
const edgeTypes = { cable: CableEdge };

// ---------- app ----------
function Editor() {
  const [catalog, setCatalog] = useState(null);
  const [health, setHealth] = useState(null);
  const [backendErr, setBackendErr] = useState('');
  const [topo, setTopo] = useState(() => {
    try { return JSON.parse(localStorage.getItem('netsim.topo')) || EMPTY; } catch { return EMPTY; }
  });
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(null);
  const [tabs, setTabs] = useState([]);
  const [activeTab, setActiveTab] = useState(null);
  const [menu, setMenu] = useState(null);
  const [panelH, setPanelH] = useState(280);
  const [log, setLog] = useState('');
  const [toast, setToast] = useState('');
  const [selNodes, setSelNodes] = useState({});
  const [palQ, setPalQ] = useState('');
  const [palClosed, setPalClosed] = useState({});
  const [panelOpen, setPanelOpen] = useState(false);
  const [alarms, setAlarms] = useState({ active: [], history: [] });
  const knownAlarms = useRef(new Set());
  const rf = useReactFlow();
  const wrap = useRef(null);

  const notify = (m) => { setToast(m); setTimeout(() => setToast(''), 4000); };

  // ----- undo / redo -----
  // Every topology change is recorded; bursts (dragging a device, typing in a field) are merged
  // into one step once the topology has been quiet for 400 ms.
  const hist = useRef({ past: [], future: [], last: topo, base: null, timer: null, skip: false });
  const [, setHistTick] = useState(0);
  const flushHist = () => {
    const h = hist.current;
    if (!h.timer) return;
    clearTimeout(h.timer); h.timer = null;
    h.past.push(h.base); if (h.past.length > 200) h.past.shift();
    h.future = [];
    setHistTick((x) => x + 1);
  };
  useEffect(() => {
    const h = hist.current;
    if (topo === h.last) return;
    if (h.skip) { h.skip = false; h.last = topo; return; }
    if (!h.timer) { h.base = h.last; setHistTick((x) => x + 1); }
    h.last = topo;
    clearTimeout(h.timer);
    h.timer = setTimeout(flushHist, 400);
  }, [topo]); // eslint-disable-line react-hooks/exhaustive-deps
  const travel = (from, to) => {
    flushHist();
    const h = hist.current;
    if (!h[from].length) return;
    h[to].push(h.last);
    const t = h[from].pop();
    h.skip = true;
    setTopo(t);
    setSelNodes({});
    setSel((s) => (s && (s.kind === 'node' ? t.nodes : t.links).some((x) => x.id === s.id) ? s : null));
    setHistTick((x) => x + 1);
  };
  const undo = () => travel('past', 'future');
  const redo = () => travel('future', 'past');
  const canUndo = hist.current.past.length > 0 || !!hist.current.timer;
  const canRedo = hist.current.future.length > 0;
  useEffect(() => {
    const onKey = (e) => {
      const el = e.target;
      if (el?.closest?.('input, textarea, select, [contenteditable="true"], .xterm')) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ----- backend connection -----
  useEffect(() => {
    let stop = false;
    (async () => {
      await initApi();
      window.netsim?.agentLog().then(setLog);
      window.netsim?.onAgentLog((s) => setLog((l) => (l + s).slice(-20000)));
      while (!stop) {
        try {
          const [c, h] = await Promise.all([api.catalog(), api.health()]);
          setCatalog(c); setHealth(h); setBackendErr('');
          hist.current.skip = true;   // template normalisation is not an undoable edit
          setTopo((t) => ({ ...t, nodes: t.nodes.filter((n) => c[n.type]).map((n) => ({ ...n, config: withTemplate(c[n.type], n.config) })) }));
          const lab = await api.lab();
          if (lab.nodes.length) setRunning(true);
          return;
        } catch (e) {
          setBackendErr(e.message);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
    return () => { stop = true; };
  }, []);

  useEffect(() => { localStorage.setItem('netsim.topo', JSON.stringify(topo)); }, [topo]);

  // ----- live sync of topology while running (positions excluded) -----
  const syncKey = useMemo(() => JSON.stringify({
    nodes: topo.nodes.map(({ x, y, ...n }) => n), links: topo.links,
  }), [topo]);
  useEffect(() => {
    if (!running) return;
    const t = setTimeout(async () => {
      try { setBusy(true); await api.sync(JSON.parse(syncKey)); } catch (e) { notify(`Apply failed: ${e.message}`); } finally { setBusy(false); }
    }, 250);
    return () => clearTimeout(t);
  }, [syncKey, running]);

  // runtime alarms
  const onAlarms = (m) => {
    setAlarms({ active: m.active || [], history: m.history || [] });
    for (const a of m.active || []) {
      if (knownAlarms.current.has(a.id)) continue;
      knownAlarms.current.add(a.id);
      notify(`ALARM (${a.severity}): ${a.text}`);
    }
  };
  useEffect(() => {
    if (!running) { setAlarms({ active: [], history: [] }); knownAlarms.current = new Set(); return undefined; }
    api.alarms().then(onAlarms).catch(() => {});
    const id = setInterval(() => api.alarms().then(onAlarms).catch(() => {}), 5000);
    return () => clearInterval(id);
  }, [running]); // eslint-disable-line react-hooks/exhaustive-deps

  // pick up config changes made from the device CLI
  useEffect(() => {
    if (!running) return;
    const ws = api.ws('/ws/events');
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'alarms') { onAlarms(m); return; }
      if (m.type !== 'lab') return;
      setTopo((t) => {
        let changed = false;
        const nodes = t.nodes.map((n) => {
          const r = m.lab.nodes.find((x) => x.id === n.id);
          if (r && JSON.stringify(r.config) !== JSON.stringify(n.config)) {
            const known = JSON.stringify(stripDefaults(n.config));
            if (JSON.stringify(stripDefaults(r.config)) !== known) { changed = true; return { ...n, config: r.config }; }
          }
          return n;
        });
        return changed ? { ...t, nodes } : t;
      });
    };
    return () => ws.close();
  }, [running]);

  // ----- topology editing -----
  const nextId = (prefix, list) => {
    let i = 1;
    const ids = new Set(list.map((x) => x.id));
    while (ids.has(`${prefix}${i}`)) i++;
    return `${prefix}${i}`;
  };

  const addNode = (type, pos) => {
    const cat = catalog[type];
    setTopo((t) => {
      const id = nextId('n', t.nodes);
      const count = t.nodes.filter((n) => n.type === type).length + 1;
      const base = cat.prompt || cat.label.split(' ')[0];
      return { ...t, nodes: [...t.nodes, { id, type, name: `${base}-${count}`, x: pos.x, y: pos.y, config: structuredClone(cat.defaults || {}) }] };
    });
  };

  const updateNode = (id, patch) => setTopo((t) => ({ ...t, nodes: t.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }));
  const updateLink = (id, patch) => setTopo((t) => ({ ...t, links: t.links.map((l) => (l.id === id ? { ...l, ...patch } : l)) }));
  const deleteNode = (id) => {
    setTopo((t) => ({ ...t, nodes: t.nodes.filter((n) => n.id !== id), links: t.links.filter((l) => l.a.node !== id && l.b.node !== id) }));
    setSelNodes((s) => { const n = { ...s }; delete n[id]; return n; });
    setTabs((ts) => ts.filter((x) => x.nodeId !== id));
    setSel(null);
  };
  const deleteLink = (id) => {
    setTopo((t) => ({ ...t, links: t.links.filter((l) => l.id !== id) }));
    setTabs((ts) => ts.filter((x) => x.linkId !== id));
    setSel(null);
  };

  const freePort = (t, nodeId) => {
    const n = t.nodes.find((x) => x.id === nodeId);
    return portsFor(catalog[n.type], n.config).find((p) => !t.links.some((l) => (l.a.node === nodeId && l.a.port === p.id) || (l.b.node === nodeId && l.b.port === p.id)));
  };

  const onConnect = useCallback((c) => {
    if (c.source === c.target) return;
    setTopo((t) => {
      const pa = freePort(t, c.source); const pb = freePort(t, c.target);
      if (!pa || !pb) { notify('Tidak ada port kosong di salah satu perangkat.'); return t; }
      const id = nextId('l', t.links);
      return { ...t, links: [...t.links, { id, a: { node: c.source, port: pa.id }, b: { node: c.target, port: pb.id }, up: true }] };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog]);

  // ----- actions -----
  const openTab = (tab) => {
    setTabs((ts) => (ts.some((x) => x.key === tab.key) ? ts : [...ts, tab]));
    setActiveTab(tab.key);
    setPanelOpen(true);
  };
  const onAction = (what, id, extra) => {
    setMenu(null);
    const n = topo.nodes.find((x) => x.id === id);
    if (what === 'console' || what === 'shell') {
      if (!running) return notify('Start the lab first.');
      const cli = catalog[n.type].cli && what === 'console';
      openTab({ key: `${what}:${id}`, kind: 'term', nodeId: id, mode: cli ? 'cli' : 'shell', title: `${n.name}${cli ? ' (CLI)' : ''}` });
    } else if (what === 'capture') {
      if (!running) return notify('Start the lab first.');
      const l = topo.links.find((x) => x.id === id);
      const end = extra === 'b' ? l.b : l.a;
      const en = topo.nodes.find((x) => x.id === end.node);
      const port = portsFor(catalog[en.type], en.config).find((p) => p.id === end.port)?.label;
      openTab({ key: `cap:${id}:${extra}:${Date.now()}`, kind: 'cap', linkId: id, side: extra, title: `${en.name} ${port}` });
    } else if (what === 'toggleLink') {
      const l = topo.links.find((x) => x.id === id);
      updateLink(id, { up: l.up === false });
    } else if (what === 'deleteLink') deleteLink(id);
    else if (what === 'deleteNode') deleteNode(id);
  };

  const start = async () => {
    const errs = problems.filter((p) => p.sev === 'error');
    if (errs.length && !confirm(`The topology has ${errs.length} error(s):\n\n${errs.slice(0, 5).map((p) => `- ${p.msg}`).join('\n\n')}${errs.length > 5 ? `\n\n…and ${errs.length - 5} more` : ''}\n\nStart the lab anyway?`)) {
      openTab({ key: 'problems', kind: 'problems', title: 'Problems' });
      return;
    }
    setBusy(true);
    try {
      await api.sync(JSON.parse(syncKey));
      setRunning(true);
      notify('Lab running.');
    } catch (e) { notify(`Start failed: ${e.message}`); } finally { setBusy(false); }
  };
  const stop = async () => {
    setBusy(true);
    try { await api.stop(); } catch (e) { notify(e.message); }
    setRunning(false); setTabs([]); setBusy(false);
  };

  const loadTopo = async (t) => {
    if (running) await stop();
    setTopo({ ...t, nodes: t.nodes.filter((n) => catalog[n.type]).map((n) => ({ ...n, config: withTemplate(catalog[n.type], n.config) })) });
    setSel(null);
    setSelNodes({});
    setTimeout(() => rf.fitView({ padding: 0.2 }), 50);
  };
  const saveProject = async () => {
    const data = new TextEncoder().encode(JSON.stringify({ app: 'NetworkSim', version: 1, topo }, null, 2));
    if (window.netsim) {
      const p = await window.netsim.saveFile({ defaultPath: 'lab.netsim.json', filters: [{ name: 'NetworkSim project', extensions: ['json'] }], data });
      if (p) notify(`Saved ${p}`);
    } else {
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([data])); a.download = 'lab.netsim.json'; a.click();
    }
  };
  const openProject = async () => {
    if (!window.netsim) return;
    const r = await window.netsim.openFile({ filters: [{ name: 'NetworkSim project', extensions: ['json'] }] });
    if (!r) return;
    try { loadTopo(JSON.parse(r.text).topo); } catch (e) { notify(`Invalid file: ${e.message}`); }
  };

  // ----- react-flow mapping -----
  const problems = useMemo(() => validate(topo, catalog, health?.features), [syncKey, catalog, health]); // eslint-disable-line react-hooks/exhaustive-deps
  const SEV_RANK = { critical: 0, error: 0, major: 1, warning: 1, minor: 2, info: 3 };
  const marks = useMemo(() => {
    const nodes = {}; const links = {};
    const put = (map, id, sev, text) => {
      const cur = map[id];
      if (!cur) map[id] = { sev, text, count: 1 };
      else { cur.count += 1; cur.text += `\n${text}`; if (SEV_RANK[sev] < SEV_RANK[cur.sev]) cur.sev = sev; }
    };
    for (const p of problems) {
      if (p.sev === 'info') continue;
      p.nodes.forEach((id) => put(nodes, id, p.sev, p.msg));
      p.links.forEach((id) => put(links, id, p.sev, p.msg));
    }
    for (const a of alarms.active) {
      if (topo.links.some((l) => l.id === a.source)) put(links, a.source, a.severity, a.text);
      else put(nodes, a.source, a.severity, a.text);
    }
    return { nodes, links };
  }, [problems, alarms, topo.links]); // eslint-disable-line react-hooks/exhaustive-deps
  const capturing = new Set(tabs.filter((t) => t.kind === 'cap').map((t) => t.linkId));
  const rfNodes = useMemo(() => (catalog ? topo.nodes.map((n) => {
    const cat = catalog[n.type];
    const mode = n.config?.mode;
    const c = n.config || {};
    const tags = [cat.role === 'danp' ? 'DANP' : cat.role === 'danh' ? 'DANH'
      : mode === 'prp-redbox' ? 'PRP RedBox' : mode === 'hsr-redbox' ? 'HSR RedBox' : cat.role === 'switch' ? (c.mrp?.enabled ? `MRP ${c.mrp.role === 'mrm' ? 'MRM' : 'MRC'}` : c.stp?.enabled ? 'RSTP' : 'Switch') : cat.role === 'router' ? 'Router' : 'SAN'];
    if (c.ptp?.enabled) tags.push(c.ptp.role === 'gm' ? 'PTP GM' : 'PTP');
    if (c.apps?.goosePub?.enabled || c.apps?.gooseSub?.enabled) tags.push('GOOSE');
    if (c.apps?.svPub?.enabled) tags.push('SV');
    if (c.apps?.mmsServer?.enabled || c.apps?.mmsClient?.enabled) tags.push('MMS');
    if (c.apps?.modbusServer?.enabled || c.apps?.modbusClient?.enabled) tags.push('Modbus');
    return {
      id: n.id, type: 'device', position: { x: n.x ?? 0, y: n.y ?? 0 }, selected: !!selNodes[n.id],
      data: { name: n.name, icon: cat.icon, ip: n.config?.ip, tags, role: cat.role, problem: marks.nodes[n.id], state: running ? 'live' : 'stopped' },
    };
  }) : []), [topo.nodes, catalog, running, selNodes, marks]);

  const rfEdges = useMemo(() => (catalog ? topo.links.map((l, _, all) => {
    const pairKey = (x) => [x.a.node, x.b.node].sort().join('|');
    const siblings = all.filter((x) => pairKey(x) === pairKey(l));
    const na = topo.nodes.find((x) => x.id === l.a.node); const nb = topo.nodes.find((x) => x.id === l.b.node);
    if (!na || !nb) return null;
    const pa = portsFor(catalog[na.type], na.config).find((p) => p.id === l.a.port)?.label;
    const pb = portsFor(catalog[nb.type], nb.config).find((p) => p.id === l.b.port)?.label;
    // LAN A/B colouring only for PRP: the port that is an LRE port of a PRP device decides it.
    const prpLan = (n, port) => {
      const c = catalog[n.type];
      const isPrp = c.role === 'danp' || (c.role === 'switch' && n.config?.mode === 'prp-redbox');
      return isPrp && port === 'p1' ? 'A' : isPrp && port === 'p2' ? 'B' : null;
    };
    const lan = prpLan(na, l.a.port) || prpLan(nb, l.b.port);
    return {
      id: l.id, source: l.a.node, target: l.b.node, type: 'cable', selected: sel?.kind === 'link' && sel.id === l.id,
      data: { par: { i: siblings.indexOf(l), n: siblings.length }, pa, pb, up: l.up !== false, running, lan, capturing: capturing.has(l.id), problem: marks.links[l.id]?.sev },
    };
  }).filter(Boolean) : []), [topo, catalog, running, sel, tabs, marks]); // eslint-disable-line react-hooks/exhaustive-deps

  const onNodesChange = (changeset) => {
    const changes = changeset.toArray ? changeset.toArray() : changeset;
    const pos = {};
    for (const c of changes) if (c.type === 'position' && c.position) pos[c.id] = c.position;
    if (changes.some((c) => c.type === 'position')) {
      setTopo((t) => ({ ...t, nodes: t.nodes.map((n) => (pos[n.id] ? { ...n, x: pos[n.id].x, y: pos[n.id].y } : n)) }));
    }
    const selc = changes.filter((c) => c.type === 'select');
    if (selc.length) setSelNodes((s) => { const n = { ...s }; selc.forEach((c) => { n[c.id] = c.selected; }); return n; });
    changes.filter((c) => c.type === 'remove').forEach((c) => deleteNode(c.id));
  };
  const onEdgesChange = (changeset) => (changeset.toArray ? changeset.toArray() : changeset).filter((c) => c.type === 'remove').forEach((c) => deleteLink(c.id));

  const onDrop = (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('application/netsim');
    if (!type) return;
    const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    addNode(type, { x: p.x - 55, y: p.y - 40 });
  };

  // ----- render -----
  if (!catalog) {
    return (
      <div className="splash">
        <h1>NetworkSim</h1>
        <p>Menghubungkan ke backend emulasi Linux…</p>
        {backendErr && <p className="muted small">{backendErr}</p>}
        <pre className="log">{log.slice(-3000)}</pre>
        {window.netsim && <button onClick={() => window.netsim.restartAgent()}>Restart backend</button>}
      </div>
    );
  }

  const groups = {};
  for (const [type, c] of Object.entries(catalog)) (groups[c.vendor] ||= []).push([type, c]);
  const feat = health?.features || {};
  const nErr = problems.filter((p) => p.sev === 'error').length;
  const nWarn = problems.filter((p) => p.sev === 'warning').length;
  const nAlarm = alarms.active.length;
  const nUnack = alarms.active.filter((a) => !a.acked).length;
  const tabsAll = [{ key: 'problems', kind: 'problems', title: `Problems${nErr + nWarn + nAlarm ? ` (${nErr + nWarn + nAlarm})` : ''}` }, ...tabs, { key: 'log', kind: 'log', title: 'Backend log' }];
  const active = tabsAll.find((t) => t.key === activeTab) ? activeTab : tabsAll[0].key;

  return (
    <div className="app" onClick={() => setMenu(null)}>
      <header className="toolbar">
        <span className="brand"><span className="logo"><Icon name="logo" size={17} /></span> NetworkSim</span>
        <div className="tgroup">
          <button onClick={() => { if (confirm('New empty lab?')) loadTopo(EMPTY); }}><Icon name="plus" /> New</button>
          <button onClick={openProject}><Icon name="folder" /> Open</button>
          <button onClick={saveProject}><Icon name="save" /> Save</button>
        </div>
        <div className="tgroup">
          <button disabled={!canUndo} onClick={undo} title="Undo (Ctrl/Cmd+Z)"><Icon name="undo" /> Undo</button>
          <button disabled={!canRedo} onClick={redo} title="Redo (Ctrl/Cmd+Shift+Z or Ctrl+Y)"><Icon name="redo" /> Redo</button>
        </div>
        <select className="examples" value="" onChange={(e) => { const ex = EXAMPLES[Number(e.target.value)]; if (ex) loadTopo(structuredClone(ex.topo)); }}>
          <option value="">Example labs…</option>
          {EXAMPLES.map((ex, i) => <option key={ex.name} value={i}>{ex.name}</option>)}
        </select>
        <div className="sep" />
        {!running
          ? <button className="ok big" disabled={busy || !topo.nodes.length} onClick={start}><Icon name="play" /> Start lab</button>
          : <button className="danger big" disabled={busy} onClick={stop}><Icon name="stop" /> Stop</button>}
        {busy && <span className="spinner" />}
        <div className="grow" />
        <button className={`probbtn ${nErr ? 'sev-error' : nWarn ? 'sev-warning' : 'sev-ok'}`} onClick={() => { setActiveTab('problems'); setPanelOpen(true); }}
          title="Topology checks">
          <span className="pdot" /> {nErr || nWarn ? `${nErr} error${nErr === 1 ? '' : 's'} · ${nWarn} warning${nWarn === 1 ? '' : 's'}` : 'No problems'}
        </button>
        {running && (
          <button className={`probbtn ${nAlarm ? `sev-alarm ${nUnack ? 'unack' : ''}` : 'sev-ok'}`} onClick={() => { setActiveTab('problems'); setPanelOpen(true); }} title="Runtime alarms">
            <span className="pdot" /> {nAlarm ? `${nAlarm} active alarm${nAlarm === 1 ? '' : 's'}` : 'No alarms'}
          </button>
        )}
        <span className="lab-stat">{topo.nodes.length} devices · {topo.links.length} cables</span>
        <div className="feats" title={health ? JSON.stringify(health.features, null, 1) : ''}>
          <span className="chip">Linux {health?.kernel?.split('-')[0]}</span>
          {[['HSR', feat.hsr], ['PRP', feat.prp], ['HSR RedBox', feat.hsrRedbox], ['PTP', feat.ptp4l], ['LLDP', feat.lldpd]].map(([k, ok]) => (
            <span key={k} className={`chip ${ok ? 'chip-ok' : 'chip-bad'}`}>{k}</span>
          ))}
        </div>
      </header>

      <div className="main">
        <aside className="palette">
          <div className="pal-search">
            <input placeholder="Search devices / features…" value={palQ} onChange={(e) => setPalQ(e.target.value)} />
          </div>
          {Object.entries(groups).map(([vendor, all]) => {
            const q = palQ.trim().toLowerCase();
            const items = q ? all.filter(([t, c]) => [t, c.label, c.model, c.description, ...(c.features || [])].join(' ').toLowerCase().includes(q)) : all;
            if (!items.length) return null;
            const open = q || !palClosed[vendor];
            return (
            <div key={vendor} className="pal-sec">
              <div className="pal-group" onClick={() => setPalClosed((p) => ({ ...p, [vendor]: !p[vendor] }))}>
                <span><Icon name={open ? 'down' : 'right'} size={11} /> {VENDOR_LABEL[vendor] || vendor}</span><span className="cnt">{items.length}</span>
              </div>
              {open && items.map(([type, c]) => (
                <div key={type} className="pal-item" draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/netsim', type)}
                  onDoubleClick={() => addNode(type, rf.screenToFlowPosition({ x: 400, y: 300 }))}
                  title={`${c.model || c.label}\n${c.description || ''}\n\nPorts: ${c.ports.map((p) => p.label).join(', ')}${c.portSpec?.max ? ` (${c.portSpec.min}–${c.portSpec.max})` : ''}\n\nFeatures:\n${(c.features || []).map((f) => `• ${f}`).join('\n')}`}>
                  <div className={`pal-ico role-${c.role}`}><DeviceIcon kind={c.icon} size={24} /></div>
                  <div className="pal-txt"><div className="pal-label">{c.label}</div><div className="pal-model">{c.model}</div></div>
                </div>
              ))}
            </div>
            );
          })}
          <div className="legend">
            <div><i style={{ background: '#3fa7ff' }} /> LAN A</div>
            <div><i style={{ background: '#ff9f43' }} /> LAN B</div>
            <div><i style={{ background: '#36c26b' }} /> link up</div>
            <div><i style={{ background: '#ff4d4f' }} /> cable cut</div>
          </div>
        </aside>

        <div className="center">
          <div className="canvas" ref={wrap} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
            <ReactFlow
              nodes={rfNodes} edges={rfEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
              onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
              connectionMode={ConnectionMode.Loose}
              onNodeClick={(_, n) => setSel({ kind: 'node', id: n.id })}
              onEdgeClick={(_, e) => setSel({ kind: 'link', id: e.id })}
              onPaneClick={() => setSel(null)}
              onNodeDoubleClick={(_, n) => running && onAction('console', n.id)}
              onNodeContextMenu={(e, n) => { e.preventDefault(); setSel({ kind: 'node', id: n.id }); setMenu({ x: e.clientX, y: e.clientY, kind: 'node', id: n.id }); }}
              onEdgeContextMenu={(e, ed) => { e.preventDefault(); setSel({ kind: 'link', id: ed.id }); setMenu({ x: e.clientX, y: e.clientY, kind: 'link', id: ed.id }); }}
              deleteKeyCode={['Delete', 'Backspace']}
              fitView
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} color="#2a3441" />
              <Controls />
              <MiniMap pannable zoomable style={{ width: 170, height: 110 }} nodeBorderRadius={6}
                nodeColor={(nd) => ({ switch: '#8a7a55', danp: '#5a7896', danh: '#7a6a96', router: '#6a7896' }[nd.data?.role] || '#5f7a95')}
                maskColor="rgba(8,11,16,.65)" />
            </ReactFlow>
            {!topo.nodes.length && <div className="empty-hint">Drag perangkat dari kiri, atau pilih <b>Examples…</b> di toolbar</div>}
          </div>

          <div className="splitter" style={{ display: panelOpen ? undefined : 'none' }} onMouseDown={(e) => {
            const y0 = e.clientY; const h0 = panelH;
            const mv = (ev) => setPanelH(Math.max(120, Math.min(window.innerHeight - 200, h0 - (ev.clientY - y0))));
            const up = () => { document.body.classList.remove('resizing'); window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
            document.body.classList.add('resizing');
            window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
          }} />

          <div className="panel" style={{ height: panelOpen ? panelH : 31 }}>
            <div className="tabs">
              <div className="tab tab-toggle" title={panelOpen ? 'Collapse panel' : 'Expand panel'} onClick={() => setPanelOpen((o) => !o)}><Icon name={panelOpen ? 'down' : 'right'} size={12} /></div>
              {tabsAll.map((t) => (
                <div key={t.key} className={`tab ${t.key === active ? 'active' : ''}`} onClick={() => setActiveTab(t.key)}>
                  {t.kind === 'cap' ? <Icon name="capture" size={12} /> : t.kind === 'term' ? <Icon name="terminal" size={12} /> : null} {t.title}
                  {t.kind !== 'log' && <span className="x" onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.filter((x) => x.key !== t.key)); }}>×</span>}
                </div>
              ))}
            </div>
            <div className="tab-body">
              {tabs.map((t) => (t.kind === 'term'
                ? <Terminal key={t.key} nodeId={t.nodeId} mode={t.mode} visible={t.key === active} />
                : <CaptureView key={t.key} cap={t} visible={t.key === active} />))}
              {active === 'log' && <pre className="log full">{log || 'No backend output yet.'}</pre>}
              {active === 'problems' && (
                <ProblemsView problems={problems} alarms={alarms} running={running} topo={topo}
                  onSelect={(kind, id) => { setSel({ kind, id }); setSelNodes(kind === 'node' ? { [id]: true } : {}); const n = topo.nodes.find((x) => x.id === id); if (n) rf.setCenter(n.x + 80, n.y + 35, { zoom: rf.getZoom(), duration: 400 }); }}
                  onAck={(id) => api.ackAlarm(id).then(onAlarms).catch(() => {})} />
              )}
            </div>
          </div>
        </div>

        <Inspector sel={sel} topo={topo} catalog={catalog} running={running}
          updateNode={updateNode} updateLink={updateLink} onAction={onAction} />
      </div>

      {menu && (
        <div className="ctx" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {menu.kind === 'node' ? (() => {
            const n = topo.nodes.find((x) => x.id === menu.id);
            const c = catalog[n.type];
            return (
              <>
                <div className="ctx-title">{n.name}</div>
                {c.cli && <div onClick={() => onAction('console', n.id)}>Console (CLI)</div>}
                <div onClick={() => onAction('shell', n.id)}>Linux shell</div>
                {topo.links.filter((l) => l.a.node === n.id || l.b.node === n.id).map((l) => (
                  <div key={l.id} onClick={() => onAction('capture', l.id, l.a.node === n.id ? 'a' : 'b')}>
                    Capture on {portsFor(c, n.config).find((p) => p.id === (l.a.node === n.id ? l.a.port : l.b.port))?.label}
                  </div>
                ))}
                <hr />
                <div className="danger" onClick={() => onAction('deleteNode', n.id)}>Delete</div>
              </>
            );
          })() : (() => {
            const l = topo.links.find((x) => x.id === menu.id);
            const na = topo.nodes.find((x) => x.id === l.a.node); const nb = topo.nodes.find((x) => x.id === l.b.node);
            return (
              <>
                <div className="ctx-title">Cable {na.name} – {nb.name}</div>
                <div onClick={() => onAction('capture', l.id, 'a')}>Capture @ {na.name}</div>
                <div onClick={() => onAction('capture', l.id, 'b')}>Capture @ {nb.name}</div>
                <div onClick={() => onAction('toggleLink', l.id)}>{l.up === false ? 'Reconnect cable' : 'Cut cable'}</div>
                <hr />
                <div className="danger" onClick={() => onAction('deleteLink', l.id)}>Delete cable</div>
              </>
            );
          })()}
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

// Agent fills defaults (lre, ports, …); compare only user-meaningful keys.
function stripDefaults(c = {}) {
  const { lre, ports, vlans, mgmtVlan, ...rest } = c;
  return { ...rest, lre, ports: ports && Object.keys(ports).length ? ports : undefined, vlans: vlans && vlans.length > 1 ? vlans : undefined, mgmtVlan: mgmtVlan !== 1 ? mgmtVlan : undefined };
}

export default function App() {
  return <ReactFlowProvider><Editor /></ReactFlowProvider>;
}
