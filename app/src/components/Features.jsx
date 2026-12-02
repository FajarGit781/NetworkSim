// Per-template feature panels for the Inspector: configuration of the features a
// device template emulates (PTP, GOOSE/SV, Modbus, routing, STP, MRP, mirroring,
// LLDP, IGMP) plus their live state while the lab runs.
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Field, Text, Check, Select } from './ui.jsx';

/** Model, description, feature list and spec sheet of a template. */
export function TemplateInfo({ cat }) {
  if (!cat.description && !cat.features) return null;
  return (
    <div className="tpl">
      {cat.model && <div className="tpl-model">{cat.model}</div>}
      {cat.description && <p className="small">{cat.description}</p>}
      {cat.features?.length > 0 && (
        <details>
          <summary>Features ({cat.features.length})</summary>
          <ul className="feat">{cat.features.map((f) => <li key={f}>{f}</li>)}</ul>
        </details>
      )}
      {cat.specs && (
        <details>
          <summary>Spec sheet</summary>
          <table className="tbl"><tbody>
            {Object.entries(cat.specs).map(([k, v]) => <tr key={k}><td className="muted">{k}</td><td>{v}</td></tr>)}
          </tbody></table>
        </details>
      )}
    </div>
  );
}

function useStatus(nodeId, running) {
  const [st, setSt] = useState(null);
  useEffect(() => {
    if (!running) { setSt(null); return undefined; }
    let alive = true;
    const poll = () => api.status(nodeId).then((r) => alive && setSt(r)).catch(() => {});
    poll();
    const id = setInterval(poll, 1500);
    return () => { alive = false; clearInterval(id); };
  }, [nodeId, running]);
  return st;
}

const num = (v, d) => (v === '' || v === undefined || Number.isNaN(Number(v)) ? d : Number(v));

export function FeatureSections({ n, cat, c, set, running, ports }) {
  const st = useStatus(n.id, running);
  const isSwitch = cat.role === 'switch';
  return (
    <>
      {isSwitch
        ? <SwitchFeatures c={c} set={set} ports={ports} st={st} cat={cat} />
        : <HostFeatures n={n} cat={cat} c={c} set={set} st={st} running={running} />}
      {c.lldp && st?.lldp && (
        <>
          <h4>LLDP neighbors</h4>
          <table className="tbl">
            <thead><tr><th>Local</th><th>System</th><th>Port</th></tr></thead>
            <tbody>
              {st.lldp.map((x) => <tr key={x.local + x.port}><td>{ports.find((p) => p.id === x.local)?.label ?? x.local}</td><td>{x.system}</td><td>{x.portDescr || x.port}</td></tr>)}
              {!st.lldp.length && <tr><td colSpan={3} className="muted">none yet (LLDP sends every 5 s)</td></tr>}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------ end devices
function HostFeatures({ n, cat, c, set, st, running }) {
  const apps = c.apps || {};
  const setApp = (k, patch) => set({ apps: { ...apps, [k]: { ...(apps[k] || {}), ...patch } } });
  const ptp = c.ptp || {};
  const setPtp = (patch) => set({ ptp: { ...ptp, ...patch } });
  const isDan = cat.role === 'danp' || cat.role === 'danh';
  const live = st?.apps || {};
  const cmd = (x) => api.app(n.id, x).catch((e) => alert(e.message));

  return (
    <>
      <h4>Network services</h4>
      {!isDan && <Check label="LLDP" checked={c.lldp} onChange={(v) => set({ lldp: v })} />}
      {cat.role === 'host' && <Check label="IP forwarding (act as router)" checked={c.ipForward} onChange={(v) => set({ ipForward: v })} />}
      <Field label="Static routes (dst via gw, …)">
        <Text value={(c.routes || []).map((r) => `${r.dst} via ${r.via}`).join(', ')} placeholder="10.2.0.0/24 via 10.0.0.254"
          onCommit={(v) => set({ routes: v.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
            const [dst, , via] = s.split(/\s+/);
            return { dst, via };
          }).filter((r) => r.dst && r.via) })} />
      </Field>

      <h4>PTP (IEEE 1588)</h4>
      <Check label="Enabled" checked={ptp.enabled} onChange={(v) => setPtp({ enabled: v })} />
      {ptp.enabled && (
        <div className="grid2">
          <Field label="Role"><Select value={ptp.role || 'auto'} options={[['auto', 'auto (BMCA)'], ['gm', 'grandmaster'], ['slave', 'slave only']]} onChange={(v) => setPtp({ role: v })} /></Field>
          <Field label="Domain"><Text value={String(ptp.domain ?? 0)} onCommit={(v) => setPtp({ domain: num(v, 0) })} /></Field>
          <Field label="Delay mechanism"><Select value={ptp.delay || 'E2E'} options={['E2E', 'P2P']} onChange={(v) => setPtp({ delay: v })} /></Field>
          <Field label="Priority1"><Text value={String(ptp.priority1 ?? 128)} onCommit={(v) => setPtp({ priority1: num(v, 128) })} /></Field>
        </div>
      )}
      {ptp.enabled && st?.ptp && (
        <table className="tbl"><tbody>
          <tr><td className="muted">State</td><td><b>{st.ptp.state}</b></td></tr>
          <tr><td className="muted">Master</td><td className="mono">{st.ptp.gm ?? '—'}</td></tr>
          <tr><td className="muted">Offset</td><td>{st.ptp.offset ?? '—'} ns</td></tr>
          <tr><td className="muted">Path delay</td><td>{st.ptp.delay ?? '—'} ns</td></tr>
        </tbody></table>
      )}

      {cat.role !== 'router' && (
        <>
          <h4>IEC 61850 MMS</h4>
          <Check label="MMS server (TCP 102)" checked={apps.mmsServer?.enabled} onChange={(v) => setApp('mmsServer', { enabled: v })} />
          {apps.mmsServer?.enabled && (
            <Field label="IED name (logical devices = <IED>LD0 / PROT / MEAS)">
              <Text value={apps.mmsServer.iedName ?? ''} placeholder={n.name.replace(/[^A-Za-z0-9]/g, '') || 'IED1'} onCommit={(v) => setApp('mmsServer', { iedName: v.trim() || undefined })} />
            </Field>
          )}
          {live.mmsServer && (
            <>
              <table className="tbl"><tbody>
                <tr><td className="muted">Logical devices</td><td className="mono">{live.mmsServer.domains.join(', ')}</td></tr>
                <tr><td className="muted">Clients</td><td>{live.mmsServer.clients.length ? live.mmsServer.clients.map((x) => x.peer.split(':')[0]).join(', ') : 'none'} · {live.mmsServer.requests} requests</td></tr>
                <tr><td className="muted">XCBR1 Pos</td><td><b className={live.mmsServer.breaker === 'on' ? 'good' : 'bad'}>{live.mmsServer.breaker === 'on' ? 'CLOSED' : live.mmsServer.breaker === 'off' ? 'OPEN' : live.mmsServer.breaker.toUpperCase()}</b>{live.mmsServer.trip && <span className="bad"> · TRIP</span>}</td></tr>
                <tr><td className="muted">MMXU1</td><td className="mono">U {live.mmsServer.meas.U[0]} kV · I {live.mmsServer.meas.I[0]} A · {live.mmsServer.meas.f} Hz · P {live.mmsServer.meas.P} MW</td></tr>
              </tbody></table>
              <div className="btnrow">
                <button className="mini" onClick={() => cmd({ cmd: 'breaker', close: false })}>Open breaker (local)</button>
                <button className="mini" onClick={() => cmd({ cmd: 'breaker', close: true })}>Close breaker (local)</button>
              </div>
              {live.mmsServer.log?.length > 0 && <div className="mono small muted">{live.mmsServer.log.slice(-3).map((l) => <div key={l}>{l}</div>)}</div>}
            </>
          )}
          <Check label="MMS client (SCADA / gateway)" checked={apps.mmsClient?.enabled} onChange={(v) => setApp('mmsClient', { enabled: v })} />
          {apps.mmsClient?.enabled && (
            <div className="grid2">
              <Field label="IED IP"><Text value={apps.mmsClient.target ?? ''} placeholder="10.0.0.21" onCommit={(v) => setApp('mmsClient', { target: v.trim() })} /></Field>
              <Field label="Poll interval (ms)"><Text value={String(apps.mmsClient.interval ?? 1000)} onCommit={(v) => setApp('mmsClient', { interval: num(v, 1000) })} /></Field>
            </div>
          )}
          {apps.mmsClient?.enabled && !apps.mmsClient.target && <div className="muted small">Set the IED IP address to associate.</div>}
          {live.mmsClient && (
            <>
              <div className="small">
                {live.mmsClient.error ? <span className="bad">{live.mmsClient.error}</span> : <span className="good">associated</span>}
                {live.mmsClient.identify && <> · {live.mmsClient.identify.vendor} {live.mmsClient.identify.model}</>} · rtt {live.mmsClient.rtt_ms ?? '—'} ms · polls {live.mmsClient.ok}
              </div>
              {Object.entries(live.mmsClient.model || {}).flatMap(([d, lns]) => lns.filter((x) => x.startsWith('CSWI')).map((ln) => (
                <div key={d + ln} className="btnrow">
                  <span className="small mono">{d}/{ln}</span>
                  <button className="mini" onClick={() => cmd({ cmd: 'mms-operate', ref: `${d}/${ln}`, close: false })}>Open</button>
                  <button className="mini" onClick={() => cmd({ cmd: 'mms-operate', ref: `${d}/${ln}`, close: true })}>Close</button>
                </div>
              )))}
              {live.mmsClient.lastCmd && <div className="small muted">last command: {live.mmsClient.lastCmd}</div>}
              {Object.keys(live.mmsClient.values || {}).length > 0 && (
                <details open>
                  <summary>Data model values ({Object.keys(live.mmsClient.values).length})</summary>
                  <table className="tbl"><tbody>
                    {Object.entries(live.mmsClient.values).map(([k, v]) => <tr key={k}><td className="mono">{k.replace(/^[^/]*\//, '')}</td><td><b>{String(v)}</b></td></tr>)}
                  </tbody></table>
                </details>
              )}
            </>
          )}

          <h4>IEC 61850 GOOSE</h4>
          <Check label="Publisher" checked={apps.goosePub?.enabled} onChange={(v) => setApp('goosePub', { enabled: v })} />
          {apps.goosePub?.enabled && (
            <div className="grid2">
              <Field label="gocbRef"><Text value={apps.goosePub.gocbRef ?? ''} placeholder="IED1LD0/LLN0$GO$gcbTrip" onCommit={(v) => setApp('goosePub', { gocbRef: v })} /></Field>
              <Field label="APPID"><Text value={apps.goosePub.appid ?? '0x0001'} onCommit={(v) => setApp('goosePub', { appid: v })} /></Field>
              <Field label="VLAN (empty = untagged)"><Text value={String(apps.goosePub.vlan ?? '')} onCommit={(v) => setApp('goosePub', { vlan: v ? num(v, undefined) : undefined })} /></Field>
              <Field label="T0 / Tmax (ms)"><Text value={`${apps.goosePub.minTime ?? 4}/${apps.goosePub.maxTime ?? 1000}`}
                onCommit={(v) => { const [a, b] = v.split('/'); setApp('goosePub', { minTime: num(a, 4), maxTime: num(b, 1000) }); }} /></Field>
            </div>
          )}
          {live.goosePub && (
            <table className="tbl">
              <thead><tr><th>Dataset</th><th>Value</th><th /></tr></thead>
              <tbody>
                {live.goosePub.values.map((v, i) => (
                  <tr key={i}>
                    <td>{live.goosePub.names?.[i] ?? `Value${i + 1}`}</td><td><b>{String(v)}</b></td>
                    <td>{typeof v === 'boolean' && <button className="mini" onClick={() => cmd({ cmd: 'goose-toggle', index: i })}>toggle</button>}</td>
                  </tr>
                ))}
                <tr><td colSpan={3} className="muted">stNum {live.goosePub.stNum} · sqNum {live.goosePub.sqNum} · tx {live.goosePub.tx} · interval {live.goosePub.interval_ms} ms</td></tr>
              </tbody>
            </table>
          )}
          <Check label="Subscriber" checked={apps.gooseSub?.enabled} onChange={(v) => setApp('gooseSub', { enabled: v })} />
          {live.gooseSub?.length > 0 && (
            <table className="tbl">
              <thead><tr><th>gocb</th><th>st/sq</th><th>Values</th><th>OK</th></tr></thead>
              <tbody>{live.gooseSub.map((g) => (
                <tr key={g.gocbRef}><td title={g.src}>{g.goID || g.gocbRef}</td><td>{g.stNum}/{g.sqNum}</td>
                  <td>{(g.values || []).map(String).join(', ')}</td><td>{g.valid ? <span className="good">OK</span> : <span className="bad">TAL expired</span>}{g.outOfSeq ? ` (${g.outOfSeq} oos)` : ''}</td></tr>
              ))}</tbody>
            </table>
          )}

          <h4>IEC 61850-9-2LE Sampled Values</h4>
          <Check label="Publisher (merging unit)" checked={apps.svPub?.enabled} onChange={(v) => setApp('svPub', { enabled: v })} />
          {apps.svPub?.enabled && (
            <div className="grid2">
              <Field label="svID"><Text value={apps.svPub.svID ?? 'MU01'} onCommit={(v) => setApp('svPub', { svID: v })} /></Field>
              <Field label="Frequency"><Select value={String(apps.svPub.freq ?? 50)} options={[['50', '50 Hz'], ['60', '60 Hz']]} onChange={(v) => setApp('svPub', { freq: Number(v) })} /></Field>
              <Field label="Samples / cycle"><Select value={String(apps.svPub.samplesPerCycle ?? 80)} options={[['16', '16'], ['80', '80 (protection)'], ['256', '256 (metering)']]} onChange={(v) => setApp('svPub', { samplesPerCycle: Number(v) })} /></Field>
              <Field label="I / U nominal"><Text value={`${apps.svPub.current ?? 100}/${apps.svPub.voltage ?? 66000}`}
                onCommit={(v) => { const [a, b] = v.split('/'); setApp('svPub', { current: num(a, 100), voltage: num(b, 66000) }); }} /></Field>
            </div>
          )}
          {live.svPub && (
            <div className="btnrow">
              <span className="muted small">rate {live.svPub.rate}/s</span>
              <button className="mini" onClick={() => cmd({ cmd: 'sv-fault', on: true })}>inject fault</button>
              <button className="mini" onClick={() => cmd({ cmd: 'sv-fault', on: false })}>clear fault</button>
            </div>
          )}
          <Check label="Subscriber" checked={apps.svSub?.enabled} onChange={(v) => setApp('svSub', { enabled: v })} />
          {live.svSub?.length > 0 && (
            <table className="tbl">
              <thead><tr><th>svID</th><th>rate</th><th>lost</th><th>Ia peak</th></tr></thead>
              <tbody>{live.svSub.map((s) => <tr key={s.svID}><td>{s.svID}</td><td>{s.rate}/s</td><td>{s.lost}</td><td>{Math.round(s.peakI ?? 0)} A</td></tr>)}</tbody>
            </table>
          )}

          <h4>Modbus/TCP</h4>
          <Check label="Server (:502)" checked={apps.modbusServer?.enabled} onChange={(v) => setApp('modbusServer', { enabled: v })} />
          {live.modbusServer && <div className="muted small">requests {live.modbusServer.requests} · HR0–7: {live.modbusServer.registers?.join(', ')}</div>}
          <Check label="Client (poll FC3)" checked={apps.modbusClient?.enabled} onChange={(v) => setApp('modbusClient', { enabled: v })} />
          {apps.modbusClient?.enabled && (
            <div className="grid2">
              <Field label="Target IP"><Text value={apps.modbusClient.target ?? ''} placeholder="10.0.0.10" onCommit={(v) => setApp('modbusClient', { target: v.trim() })} /></Field>
              <Field label="Interval (ms)"><Text value={String(apps.modbusClient.interval ?? 1000)} onCommit={(v) => setApp('modbusClient', { interval: num(v, 1000) })} /></Field>
              <Field label="Start register"><Text value={String(apps.modbusClient.address ?? 0)} onCommit={(v) => setApp('modbusClient', { address: num(v, 0) })} /></Field>
              <Field label="Count"><Text value={String(apps.modbusClient.count ?? 4)} onCommit={(v) => setApp('modbusClient', { count: num(v, 4) })} /></Field>
            </div>
          )}
          {apps.modbusClient?.enabled && !apps.modbusClient.target && <div className="muted small">Set a target IP to start polling.</div>}
          {live.modbusClient && (
            <div className="small">ok {live.modbusClient.ok} · errors {live.modbusClient.errors} · rtt {live.modbusClient.rtt_ms} ms
              {live.modbusClient.values && <> · [{live.modbusClient.values.join(', ')}]</>}
              {live.modbusClient.error && <span className="bad"> {live.modbusClient.error}</span>}</div>
          )}
        </>
      )}
    </>
  );
}

// ------------------------------------------------------------------- switches
function SwitchFeatures({ c, set, ports, st, cat }) {
  const stp = { enabled: false, priority: 32768, helloTime: 2, maxAge: 20, forwardDelay: 15, ...(c.stp || {}) };
  const mrp = { enabled: false, role: 'mrc', port1: 'p1', port2: 'p2', recovery: 200, ...(c.mrp || {}) };
  const mirror = { enabled: false, sources: [], dest: '', direction: 'both', ...(c.mirror || {}) };
  const mode = c.mode || cat.defaults?.mode || 'switch';
  const lre = new Set(mode !== 'switch' ? cat.lrePorts || [] : []);
  const swPorts = ports.filter((p) => !lre.has(p.id));
  const opts = swPorts.map((p) => [p.id, p.label]);
  const label = (id) => ports.find((p) => p.id === id)?.label ?? id;

  return (
    <>
      <h4>Services</h4>
      <Check label="LLDP" checked={c.lldp !== false} onChange={(v) => set({ lldp: v })} />
      <Check label="IGMP snooping" checked={c.igmpSnooping} onChange={(v) => set({ igmpSnooping: v })} />
      <Field label="MAC aging (s)"><Text value={String(c.mac?.agingTime ?? 300)} onCommit={(v) => set({ mac: { ...(c.mac || {}), agingTime: num(v, 300) } })} /></Field>

      <h4>Spanning Tree (RSTP)</h4>
      <Check label="Enabled" checked={stp.enabled} onChange={(v) => set({ stp: { ...stp, enabled: v } })} />
      {stp.enabled && mrp.enabled && <div className="bad small">MRP is on: STP is disabled while MRP runs.</div>}
      {stp.enabled && (
        <div className="grid2">
          <Field label="Bridge priority"><Select value={String(stp.priority)} options={Array.from({ length: 16 }, (_, i) => String(i * 4096))} onChange={(v) => set({ stp: { ...stp, priority: Number(v) } })} /></Field>
          <Field label="Hello (s)"><Text value={String(stp.helloTime)} onCommit={(v) => set({ stp: { ...stp, helloTime: num(v, 2) } })} /></Field>
          <Field label="Forward delay (s)"><Text value={String(stp.forwardDelay)} onCommit={(v) => set({ stp: { ...stp, forwardDelay: num(v, 15) } })} /></Field>
          <Field label="Max age (s)"><Text value={String(stp.maxAge)} onCommit={(v) => set({ stp: { ...stp, maxAge: num(v, 20) } })} /></Field>
        </div>
      )}
      {stp.enabled && st?.bridge && (
        <div className="small">Root {st.bridge.rootId === st.bridge.bridgeId ? <b>this bridge</b> : <span className="mono">{st.bridge.rootId}</span>} · root port {st.bridge.rootPort || '—'} · cost {st.bridge.rootPathCost}</div>
      )}

      <h4>MRP (IEC 62439-2)</h4>
      <Check label="Enabled" checked={mrp.enabled} onChange={(v) => set({ mrp: { ...mrp, enabled: v } })} />
      {mrp.enabled && (
        <div className="grid2">
          <Field label="Role"><Select value={mrp.role} options={[['mrm', 'Manager (MRM)'], ['mrc', 'Client (MRC)']]} onChange={(v) => set({ mrp: { ...mrp, role: v } })} /></Field>
          <Field label="Recovery"><Select value={String(mrp.recovery)} options={[['200', '200 ms'], ['500', '500 ms']]} onChange={(v) => set({ mrp: { ...mrp, recovery: Number(v) } })} /></Field>
          <Field label="Ring port 1"><Select value={mrp.port1} options={opts} onChange={(v) => set({ mrp: { ...mrp, port1: v } })} /></Field>
          <Field label="Ring port 2"><Select value={mrp.port2} options={opts} onChange={(v) => set({ mrp: { ...mrp, port2: v } })} /></Field>
        </div>
      )}
      {mrp.enabled && (lre.has(mrp.port1) || lre.has(mrp.port2)) && <div className="bad small">Ring ports must not be PRP/HSR ports.</div>}
      {mrp.enabled && st?.mrp && (
        <table className="tbl"><tbody>
          <tr><td className="muted">Ring</td><td><b className={st.mrp.ring === 'closed' ? 'good' : 'bad'}>{st.mrp.ring}</b>{st.mrp.blocked ? ` (blocking ${label(st.mrp.blocked)})` : ''}</td></tr>
          <tr><td className="muted">Ring ports</td><td>{Object.entries(st.mrp.ports || {}).map(([p, s]) => `${label(p)}: ${s}`).join(' · ')}</td></tr>
          <tr><td className="muted">Transitions</td><td>{st.mrp.transitions}</td></tr>
        </tbody></table>
      )}

      <h4>Port mirroring</h4>
      <Check label="Enabled" checked={mirror.enabled} onChange={(v) => set({ mirror: { ...mirror, enabled: v } })} />
      {mirror.enabled && (
        <div className="grid2">
          <Field label="Source ports (labels, comma)">
            <Text value={mirror.sources.map(label).join(', ')} placeholder="1/1, 1/2"
              onCommit={(v) => set({ mirror: { ...mirror, sources: v.split(',').map((s) => s.trim()).filter(Boolean).map((s) => ports.find((p) => p.label === s || p.id === s)?.id).filter(Boolean) } })} />
          </Field>
          <Field label="Destination"><Select value={mirror.dest} options={[['', '—'], ...opts]} onChange={(v) => set({ mirror: { ...mirror, dest: v } })} /></Field>
          <Field label="Direction"><Select value={mirror.direction} options={[['both', 'both'], ['rx', 'ingress (rx)'], ['tx', 'egress (tx)']]} onChange={(v) => set({ mirror: { ...mirror, direction: v } })} /></Field>
        </div>
      )}

      {st?.fdb && (
        <details>
          <summary>MAC table ({st.fdb.length})</summary>
          <table className="tbl">
            <thead><tr><th>MAC</th><th>VLAN</th><th>Port</th><th>Type</th></tr></thead>
            <tbody>{st.fdb.map((e) => <tr key={e.mac + e.vlan + e.port}><td className="mono">{e.mac}</td><td>{e.vlan ?? '-'}</td><td>{label(e.port)}</td><td>{e.type}</td></tr>)}</tbody>
          </table>
        </details>
      )}
    </>
  );
}
