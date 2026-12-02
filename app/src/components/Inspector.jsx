import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { portsFor } from '../ports.js';
import { FeatureSections, TemplateInfo } from './Features.jsx';
import { Field, Text, IpField } from './ui.jsx';
import { DeviceIcon } from './icons.jsx';
import Icon from './Icon.jsx';

const MODE_LABEL = { switch: 'Switch only', 'prp-redbox': 'PRP RedBox', 'hsr-redbox': 'HSR RedBox (SAN)' };

export default function Inspector({ sel, topo, catalog, running, updateNode, updateLink, onAction }) {
  if (!sel) {
    return (
      <div className="inspector">
        <h3>Inspector</h3>
        <p className="muted">Pilih perangkat atau kabel untuk melihat/mengubah konfigurasi.</p>
        <div className="help">
          <b>Cara pakai</b>
          <ol>
            <li>Drag perangkat dari palet kiri ke canvas.</li>
            <li>Tarik dari titik bulat di perangkat ke perangkat lain untuk memasang kabel (port kosong dipilih otomatis).</li>
            <li>Klik <b>Start lab</b> untuk menjalankan emulasi.</li>
            <li>Klik kanan perangkat → Console; klik kanan kabel → Capture / Cut cable.</li>
          </ol>
        </div>
      </div>
    );
  }
  if (sel.kind === 'node') {
    const n = topo.nodes.find((x) => x.id === sel.id);
    if (!n) return null;
    return <NodeInspector n={n} cat={catalog[n.type]} topo={topo} running={running} updateNode={updateNode} onAction={onAction} />;
  }
  const l = topo.links.find((x) => x.id === sel.id);
  if (!l) return null;
  return <LinkInspector l={l} topo={topo} catalog={catalog} updateLink={updateLink} onAction={onAction} running={running} />;
}

const ROLE_LABEL = { host: 'End device (SAN)', router: 'Router', danp: 'PRP node (DANP)', danh: 'HSR node (DANH)', switch: 'Switch' };

function NodeInspector({ n, cat, topo, running, updateNode, onAction }) {
  const c = n.config || {};
  const set = (patch) => updateNode(n.id, { config: { ...c, ...patch } });
  const isSwitch = cat.role === 'switch';
  const mode = c.mode || cat.defaults?.mode || 'switch';
  const hasLre = cat.role === 'danp' || cat.role === 'danh' || (isSwitch && mode !== 'switch');
  const ports = portsFor(cat, c);
  const portUsed = (pid) => topo.links.find((l) => (l.a.node === n.id && l.a.port === pid) || (l.b.node === n.id && l.b.port === pid));
  const [tab, setTab] = useState('general');
  const connected = ports.filter((p) => portUsed(p.id)).length;
  const TABS = [['general', 'General'], ['ports', `Ports ${connected}/${ports.length}`], ['features', 'Features'], ['status', 'Status']];

  return (
    <div className="inspector">
      <div className="insp-head">
        <div className={`insp-ico role-${cat.role}`}><DeviceIcon kind={cat.icon} size={34} /></div>
        <div className="insp-title">
          <h3>{n.name}</h3>
          <div className="muted small">{cat.label}</div>
          <div className="chips">
            <span className={`chip role-${cat.role}`}>{isSwitch && mode !== 'switch' ? (mode === 'prp-redbox' ? 'PRP RedBox' : 'HSR RedBox') : ROLE_LABEL[cat.role]}</span>
            <span className={`chip ${running ? 'chip-live' : ''}`}>{running ? 'running' : 'stopped'}</span>
          </div>
        </div>
      </div>
      <div className="btnrow">
        <button className="grow-btn" disabled={!running} onClick={() => onAction('console', n.id)}><Icon name="terminal" /> {cat.cli ? 'CLI console' : 'Console'}</button>
        <button className="grow-btn" disabled={!running} onClick={() => onAction('shell', n.id)}><Icon name="terminal" /> Linux shell</button>
      </div>

      <div className="itabs">
        {TABS.map(([k, t]) => <div key={k} className={`itab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>{t}</div>)}
      </div>

      {tab === 'general' && (
        <div className="section">
          <Field label="Name"><Text value={n.name} onCommit={(v) => updateNode(n.id, { name: v })} /></Field>
          <IpField label={isSwitch ? 'Management IP / subnet mask' : 'IP address / subnet mask'} value={c.ip} onCommit={(v) => set({ ip: v })} />
          <Field label="Default gateway"><Text value={c.gw} placeholder="(none)" onCommit={(v) => set({ gw: v.trim() })} /></Field>

          {isSwitch && cat.modes.length > 1 && (
            <Field label="Redundancy mode">
              <div className="seg">
                {cat.modes.map((m) => <button key={m} className={mode === m ? 'on' : ''} onClick={() => set({ mode: m })}>{MODE_LABEL[m]}</button>)}
              </div>
            </Field>
          )}
          {hasLre && (
            <Field label="Supervision address (01:15:4E:00:01:XX)">
              <Text value={String(isSwitch ? c.lre?.supervision ?? 0 : c.supervision ?? 0)}
                onCommit={(v) => (isSwitch ? set({ lre: { ...(c.lre || {}), supervision: Number(v) || 0 } }) : set({ supervision: Number(v) || 0 }))} />
            </Field>
          )}
          {isSwitch && (
            <>
              <h4>VLANs</h4>
              <Field label="VLAN list (id:name, …)">
                <Text value={(c.vlans || [{ id: 1, name: 'default' }]).map((v) => `${v.id}:${v.name}`).join(', ')}
                  onCommit={(v) => {
                    const vlans = v.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
                      const [id, ...name] = s.split(':');
                      return { id: Number(id), name: name.join(':') || `VLAN${id}` };
                    }).filter((x) => x.id >= 1 && x.id <= 4094);
                    if (!vlans.some((x) => x.id === 1)) vlans.unshift({ id: 1, name: 'default' });
                    set({ vlans });
                  }} />
              </Field>
              <Field label="Management VLAN"><Text value={String(c.mgmtVlan ?? 1)} onCommit={(v) => set({ mgmtVlan: Number(v) || 1 })} /></Field>
            </>
          )}
          <TemplateInfo cat={cat} />
        </div>
      )}

      {tab === 'ports' && (
        <div className="section">
          {cat.portSpec && !cat.portSpec.fixed && (
            <Field label={`Port count (${cat.portSpec.min}–${cat.portSpec.max})`}>
              <Text value={String(c.portCount ?? cat.portSpec.count)} onCommit={(v) => {
                const k = Math.max(cat.portSpec.min, Math.min(cat.portSpec.max, Number(v) || cat.portSpec.count));
                const used = topo.links.flatMap((l) => [l.a, l.b]).filter((e) => e.node === n.id).map((e) => Number(e.port.slice(1)));
                if (used.some((x) => x > k)) return alert('Remove the cables on the higher ports first.');
                set({ portCount: k });
              }} />
            </Field>
          )}
          <div className="portgrid">
            {ports.map((p) => {
              const l = portUsed(p.id);
              const lrePort = hasLre && ['p1', 'p2'].includes(p.id);
              return <div key={p.id} className={`pg ${l ? (l.up === false ? 'cut' : 'up') : ''} ${lrePort ? (p.id === 'p1' ? 'lan-a' : 'lan-b') : ''}`} title={p.label}>{p.label}</div>;
            })}
          </div>
          <table className="tbl">
            <thead><tr><th>Port</th><th>Role</th><th>Connected to</th>{isSwitch && <th>PVID</th>}{isSwitch && <th>Tagged</th>}</tr></thead>
            <tbody>
              {ports.map((p) => {
                const l = portUsed(p.id);
                const peer = l && (l.a.node === n.id ? l.b : l.a);
                const peerNode = peer && topo.nodes.find((x) => x.id === peer.node);
                const lrePort = hasLre && ['p1', 'p2'].includes(p.id);
                const pc = c.ports?.[p.id] || {};
                return (
                  <tr key={p.id}>
                    <td><b>{p.label}</b></td>
                    <td>{lrePort ? <span className={`chip ${p.id === 'p1' ? 'lan-a' : 'lan-b'}`}>{p.id === 'p1' ? 'LAN A' : 'LAN B'}</span> : <span className="muted">{cat.role === 'switch' ? 'bridge' : 'host'}</span>}</td>
                    <td>{peerNode ? <>{peerNode.name}{l.up === false && <span className="bad"> (cut)</span>}</> : <span className="muted">—</span>}</td>
                    {isSwitch && <td>{lrePort ? '' : <Text value={String(pc.pvid ?? 1)} onCommit={(v) => set({ ports: { ...(c.ports || {}), [p.id]: { ...pc, pvid: Number(v) || 1, untagged: [Number(v) || 1] } } })} />}</td>}
                    {isSwitch && <td>{lrePort ? '' : <Text value={(pc.tagged || []).join(',')} placeholder="-" onCommit={(v) => set({ ports: { ...(c.ports || {}), [p.id]: { ...pc, tagged: v.split(/[ ,]+/).filter(Boolean).map(Number) } } })} />}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'features' && (
        <div className="section">
          <FeatureSections n={n} cat={cat} c={c} set={set} running={running} ports={ports} />
        </div>
      )}

      {tab === 'status' && (
        <div className="section">
          {!running && <div className="empty-card">Start the lab to see live tables (DAN/VDAN, proxy nodes, LRE counters, MRP, PTP, MAC table).</div>}
          {hasLre && running && <LreTables nodeId={n.id} />}
          {running && !hasLre && <div className="muted small">Live values of the features are shown in the <b>Features</b> tab.</div>}
        </div>
      )}
    </div>
  );
}

function LreTables({ nodeId }) {
  const [t, setT] = useState(null);
  useEffect(() => {
    let alive = true;
    const poll = () => api.lre(nodeId).then((r) => alive && setT(r)).catch(() => {});
    poll();
    const id = setInterval(poll, 1000);
    return () => { alive = false; clearInterval(id); };
  }, [nodeId]);
  if (!t) return null;
  const st = t.stats;
  return (
    <>
      <h4>DAN/VDAN table</h4>
      <table className="tbl">
        <thead><tr><th>MAC</th><th>Last seen A</th><th>Last seen B</th></tr></thead>
        <tbody>
          {t.nodes.map((x) => (
            <tr key={x.mac}><td className="mono">{x.mac}</td><td>{fmtAge(x.lastSeenA)}</td><td>{fmtAge(x.lastSeenB)}</td></tr>
          ))}
          {!t.nodes.length && <tr><td colSpan={3} className="muted">{t.note || 'empty'}</td></tr>}
        </tbody>
      </table>
      {t.proxy?.length > 0 && (
        <>
          <h4>Proxy node table</h4>
          <table className="tbl"><tbody>{t.proxy.map((m, i) => <tr key={m}><td>{i + 1}</td><td className="mono">{m}</td></tr>)}</tbody></table>
        </>
      )}
      {st && (
        <>
          <h4>Statistics</h4>
          <table className="tbl">
            <thead><tr><th></th><th>Port A</th><th>Port B</th><th>Interlink</th></tr></thead>
            <tbody>
              {t.lreStats ? (
                ['rx', 'tx', 'dup_discard', 'wrong_lan', 'no_rct', 'sup_rx', 'sup_tx'].map((k) => (
                  <tr key={k}><td>{k}</td><td>{st.A?.[k]}</td><td>{st.B?.[k]}</td><td>{st.I?.[k]}</td></tr>
                ))
              ) : (
                <>
                  <tr><td>rx frames</td><td>{st.portA?.rx.packets}</td><td>{st.portB?.rx.packets}</td><td>{st.interlink?.rx.packets ?? '-'}</td></tr>
                  <tr><td>tx frames</td><td>{st.portA?.tx.packets}</td><td>{st.portB?.tx.packets}</td><td>{st.interlink?.tx.packets ?? '-'}</td></tr>
                  <tr><td>rx dropped</td><td>{st.portA?.rx.dropped}</td><td>{st.portB?.rx.dropped}</td><td>{st.interlink?.rx.dropped ?? '-'}</td></tr>
                </>
              )}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

const fmtAge = (v) => (v === null || v === undefined || v === '-' ? '—' : typeof v === 'number' && v < 100000 ? `${v} ms` : String(v));

function LinkInspector({ l, topo, catalog, updateLink, onAction, running }) {
  const na = topo.nodes.find((x) => x.id === l.a.node); const nb = topo.nodes.find((x) => x.id === l.b.node);
  const pl = (n, p) => portsFor(catalog[n.type], n.config).find((x) => x.id === p)?.label ?? p;
  const freePorts = (n, cur) => portsFor(catalog[n.type], n.config).filter((p) => p.id === cur ||
    !topo.links.some((x) => (x.a.node === n.id && x.a.port === p.id) || (x.b.node === n.id && x.b.port === p.id)));
  const ne = l.netem || {};
  return (
    <div className="inspector">
      <h3>Cable {l.id}</h3>
      <div className="muted small">{na.name} [{pl(na, l.a.port)}] – {nb.name} [{pl(nb, l.b.port)}]</div>
      <div className="btnrow">
        <button className={l.up === false ? 'ok' : 'danger'} onClick={() => updateLink(l.id, { up: l.up === false })}>
          {l.up === false ? 'Reconnect cable' : 'Cut cable'}
        </button>
      </div>
      <div className="btnrow">
        <button disabled={!running} onClick={() => onAction('capture', l.id, 'a')}>Capture @ {na.name}</button>
        <button disabled={!running} onClick={() => onAction('capture', l.id, 'b')}>Capture @ {nb.name}</button>
      </div>
      <Field label={`${na.name} port`}>
        <select value={l.a.port} onChange={(e) => updateLink(l.id, { a: { ...l.a, port: e.target.value } })}>
          {freePorts(na, l.a.port).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </Field>
      <Field label={`${nb.name} port`}>
        <select value={l.b.port} onChange={(e) => updateLink(l.id, { b: { ...l.b, port: e.target.value } })}>
          {freePorts(nb, l.b.port).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </Field>
      <h4>Impairment (tc netem)</h4>
      <Field label="Delay (ms)"><Text value={String(ne.delay ?? '')} placeholder="0" onCommit={(v) => updateLink(l.id, { netem: { ...ne, delay: Number(v) || 0 } })} /></Field>
      <Field label="Loss (%)"><Text value={String(ne.loss ?? '')} placeholder="0" onCommit={(v) => updateLink(l.id, { netem: { ...ne, loss: Number(v) || 0 } })} /></Field>
      <button className="danger wide" onClick={() => onAction('deleteLink', l.id)}>Delete cable</button>
    </div>
  );
}
