import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position,
  ConnectionMode, useReactFlow, useInternalNode, BaseEdge, EdgeLabelRenderer,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, initApi } from './api.js';
import { EXAMPLES } from './examples.js';
import { portsFor, withTemplate } from './ports.js';
import { DeviceIcon } from './components/icons.jsx';
import Inspector from './components/Inspector.jsx';
import Terminal from './components/Terminal.jsx';
import CaptureView from './components/CaptureView.jsx';

const EMPTY = { nodes: [], links: [] };
const VENDOR_LABEL = { generic: 'Generic', iec61850: 'Substation (IEC 61850)', hirschmann: 'Hirschmann-style', modicon: 'Modicon-style' };

// ---------- canvas pieces ----------
function DeviceNode({ data, selected }) {
  const cut = data.state === 'stopped';
  return (
    <div className={`dev ${selected ? 'sel' : ''} ${cut ? 'stopped' : 'live'} role-${data.role}`}>
      <div className="dev-icon"><DeviceIcon kind={data.icon} /></div>
      <div className="dev-name">{data.name}</div>
      {data.badge && <div className="dev-badge">{data.badge}</div>}
      {data.ip && <div className="dev-ip">{data.ip}</div>}
      <Handle type="source" position={Position.Bottom} id="h" className="dev-handle" />
    </div>
  );
}

function center(n) {
  const w = n.measured?.width ?? 110; const h = n.measured?.height ?? 90;
  return { x: n.internals.positionAbsolute.x + w / 2, y: n.internals.positionAbsolute.y + h / 2 };
}

function CableEdge({ id, source, target, data, selected }) {
  const s = useInternalNode(source); const t = useInternalNode(target);
  if (!s || !t) return null;
  const a = center(s); const b = center(t);
  const path = `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
  const lab = (k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k });
  const pa = lab(0.22); const pb = lab(0.78); const mid = lab(0.5);
  const color = !data.running ? '#7b8794' : data.up ? (data.lan === 'A' ? '#3fa7ff' : data.lan === 'B' ? '#ff9f43' : '#36c26b') : '#ff4d4f';
  return (
    <>
      <BaseEdge id={id} path={path} style={{ stroke: color, strokeWidth: selected ? 4 : 2.5, strokeDasharray: data.up ? undefined : '6 5' }} />
      <EdgeLabelRenderer>
        <div className="port-label" style={{ transform: `translate(-50%,-50%) translate(${pa.x}px,${pa.y}px)` }}>{data.pa}</div>
        <div className="port-label" style={{ transform: `translate(-50%,-50%) translate(${pb.x}px,${pb.y}px)` }}>{data.pb}</div>
        {!data.up && <div className="cut-label" style={{ transform: `translate(-50%,-50%) translate(${mid.x}px,${mid.y}px)` }}>✂</div>}
        {data.capturing && <div className="cap-label" style={{ transform: `translate(-50%,-50%) translate(${mid.x}px,${mid.y - 14}px)` }}>🔍</div>}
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
  const [panelH, setPanelH] = useState(340);
  const [log, setLog] = useState('');
  const [toast, setToast] = useState('');
  const [selNodes, setSelNodes] = useState({});
  const rf = useReactFlow();
  const wrap = useRef(null);

  const notify = (m) => { setToast(m); setTimeout(() => setToast(''), 4000); };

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

  // pick up config changes made from the device CLI
  useEffect(() => {
    if (!running) return;
    const ws = api.ws('/ws/events');
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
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
    setTopo((t) => ({ nodes: t.nodes.filter((n) => n.id !== id), links: t.links.filter((l) => l.a.node !== id && l.b.node !== id) }));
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
    if (c.apps?.modbusServer?.enabled || c.apps?.modbusClient?.enabled) tags.push('Modbus');
    const badge = tags.join(' · ');
    return {
      id: n.id, type: 'device', position: { x: n.x ?? 0, y: n.y ?? 0 }, selected: !!selNodes[n.id],
      data: { name: n.name, icon: cat.icon, ip: n.config?.ip, badge, role: cat.role, state: running ? 'live' : 'stopped' },
    };
  }) : []), [topo.nodes, catalog, running, selNodes]);

  const rfEdges = useMemo(() => (catalog ? topo.links.map((l) => {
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
      data: { pa, pb, up: l.up !== false, running, lan, capturing: capturing.has(l.id) },
    };
  }).filter(Boolean) : []), [topo, catalog, running, sel, tabs]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const tabsAll = [...tabs, { key: 'log', kind: 'log', title: 'Backend log' }];
  const active = tabsAll.find((t) => t.key === activeTab) ? activeTab : tabsAll[0].key;

  return (
    <div className="app" onClick={() => setMenu(null)}>
      <header className="toolbar">
        <span className="brand">NetworkSim</span>
        <button onClick={() => { if (confirm('New empty lab?')) loadTopo(EMPTY); }}>New</button>
        <button onClick={openProject}>Open…</button>
        <button onClick={saveProject}>Save…</button>
        <select value="" onChange={(e) => { const ex = EXAMPLES[Number(e.target.value)]; if (ex) loadTopo(structuredClone(ex.topo)); }}>
          <option value="">Examples…</option>
          {EXAMPLES.map((ex, i) => <option key={ex.name} value={i}>{ex.name}</option>)}
        </select>
        <div className="sep" />
        {!running
          ? <button className="ok big" disabled={busy || !topo.nodes.length} onClick={start}>▶ Start</button>
          : <button className="danger big" disabled={busy} onClick={stop}>■ Stop</button>}
        {busy && <span className="spinner" />}
        <div className="grow" />
        <span className="status" title={health ? JSON.stringify(health.features) : ''}>
          Linux {health?.kernel} · HSR {feat.hsr ? '✓' : '✗'} · PRP {feat.prp ? '✓' : '✗'} · HSR RedBox {feat.hsrRedbox ? '✓' : '✗'} · PRP RedBox (userspace) ✓
        </span>
      </header>

      <div className="main">
        <aside className="palette">
          {Object.entries(groups).map(([vendor, items]) => (
            <div key={vendor}>
              <div className="pal-group">{VENDOR_LABEL[vendor] || vendor}</div>
              {items.map(([type, c]) => (
                <div key={type} className="pal-item" draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/netsim', type)}
                  onDoubleClick={() => addNode(type, rf.screenToFlowPosition({ x: 400, y: 300 }))}
                  title={`${c.model || c.label}\n${c.description || ''}\n\nPorts: ${c.ports.map((p) => p.label).join(', ')}${c.portSpec?.max ? ` (${c.portSpec.min}–${c.portSpec.max})` : ''}\n\nFeatures:\n${(c.features || []).map((f) => `• ${f}`).join('\n')}`}>
                  <DeviceIcon kind={c.icon} size={28} />
                  <span>{c.label}</span>
                </div>
              ))}
            </div>
          ))}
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
              <MiniMap pannable zoomable nodeColor="#3b4a5c" maskColor="rgba(0,0,0,.4)" />
            </ReactFlow>
            {!topo.nodes.length && <div className="empty-hint">Drag perangkat dari kiri, atau pilih <b>Examples…</b> di toolbar</div>}
          </div>

          <div className="splitter" onMouseDown={(e) => {
            const y0 = e.clientY; const h0 = panelH;
            const mv = (ev) => setPanelH(Math.max(120, Math.min(window.innerHeight - 200, h0 - (ev.clientY - y0))));
            const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
            window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
          }} />

          <div className="panel" style={{ height: panelH }}>
            <div className="tabs">
              {tabsAll.map((t) => (
                <div key={t.key} className={`tab ${t.key === active ? 'active' : ''}`} onClick={() => setActiveTab(t.key)}>
                  {t.kind === 'cap' ? '🔍 ' : t.kind === 'term' ? '⌨ ' : ''}{t.title}
                  {t.kind !== 'log' && <span className="x" onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.filter((x) => x.key !== t.key)); }}>×</span>}
                </div>
              ))}
            </div>
            <div className="tab-body">
              {tabs.map((t) => (t.kind === 'term'
                ? <Terminal key={t.key} nodeId={t.nodeId} mode={t.mode} visible={t.key === active} />
                : <CaptureView key={t.key} cap={t} visible={t.key === active} />))}
              {active === 'log' && <pre className="log full">{log || 'No backend output yet.'}</pre>}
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
                <div className="ctx-title">Cable {na.name} ⟷ {nb.name}</div>
                <div onClick={() => onAction('capture', l.id, 'a')}>Capture @ {na.name}</div>
                <div onClick={() => onAction('capture', l.id, 'b')}>Capture @ {nb.name}</div>
                <div onClick={() => onAction('toggleLink', l.id)}>{l.up === false ? 'Reconnect cable' : 'Cut cable ✂'}</div>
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
