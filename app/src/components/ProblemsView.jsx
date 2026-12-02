// "Problems" panel: static topology checks + runtime alarm list (active / history, acknowledge).
import { useState } from 'react';

const SEV_LABEL = { error: 'Error', warning: 'Warning', info: 'Info', critical: 'Critical', major: 'Major', minor: 'Minor' };
const fmt = (t) => new Date(t).toLocaleTimeString();

export default function ProblemsView({ problems, alarms, running, topo, onSelect, onAck }) {
  const [showInfo, setShowInfo] = useState(false);
  const [showHist, setShowHist] = useState(false);
  const name = (id) => topo.nodes.find((n) => n.id === id)?.name || (topo.links.some((l) => l.id === id) ? `cable ${id}` : id);
  const shown = problems.filter((p) => showInfo || p.sev !== 'info');
  const nInfo = problems.filter((p) => p.sev === 'info').length;

  return (
    <div className="problems">
      <section>
        <div className="pv-head">
          <b>Alarms</b>
          <span className="muted small">{running ? `${alarms.active.length} active` : 'start the lab to monitor alarms'}</span>
          <div className="grow" />
          {alarms.active.some((a) => !a.acked) && <button className="mini" onClick={() => onAck('all')}>Acknowledge all</button>}
          <label className="check small"><input type="checkbox" checked={showHist} onChange={(e) => setShowHist(e.target.checked)} /> history</label>
        </div>
        <table className="tbl pv">
          <thead><tr><th style={{ width: 86 }}>Severity</th><th style={{ width: 80 }}>Raised</th><th style={{ width: 130 }}>Source</th><th>Message</th><th style={{ width: 96 }}>State</th></tr></thead>
          <tbody>
            {alarms.active.map((a) => (
              <tr key={a.id} className={`pv-row ${a.acked ? '' : 'unacked'}`} onClick={() => onSelect(topo.links.some((l) => l.id === a.source) ? 'link' : 'node', a.source)}>
                <td><span className={`sev sev-${a.severity}`}>{SEV_LABEL[a.severity]}</span></td>
                <td className="mono">{fmt(a.raised)}</td>
                <td>{name(a.source)}</td>
                <td>{a.text}</td>
                <td>{a.acked ? <span className="muted">active, acked</span> : <button className="mini" onClick={(e) => { e.stopPropagation(); onAck(a.id); }}>Acknowledge</button>}</td>
              </tr>
            ))}
            {showHist && alarms.history.map((a) => (
              <tr key={`${a.id}h`} className="pv-row cleared" onClick={() => onSelect(topo.links.some((l) => l.id === a.source) ? 'link' : 'node', a.source)}>
                <td><span className={`sev sev-${a.severity}`}>{SEV_LABEL[a.severity]}</span></td>
                <td className="mono">{fmt(a.raised)}</td>
                <td>{name(a.source)}</td>
                <td>{a.text}</td>
                <td className="muted">cleared {fmt(a.cleared)}</td>
              </tr>
            ))}
            {!alarms.active.length && !(showHist && alarms.history.length) && <tr><td colSpan={5} className="muted">No active alarms.</td></tr>}
          </tbody>
        </table>
      </section>

      <section>
        <div className="pv-head">
          <b>Topology checks</b>
          <span className="muted small">{problems.filter((p) => p.sev === 'error').length} errors · {problems.filter((p) => p.sev === 'warning').length} warnings</span>
          <div className="grow" />
          {nInfo > 0 && <label className="check small"><input type="checkbox" checked={showInfo} onChange={(e) => setShowInfo(e.target.checked)} /> show {nInfo} hint{nInfo === 1 ? '' : 's'}</label>}
        </div>
        <table className="tbl pv">
          <tbody>
            {shown.map((p, i) => (
              <tr key={i} className="pv-row" onClick={() => p.nodes[0] ? onSelect('node', p.nodes[0]) : p.links[0] && onSelect('link', p.links[0])}>
                <td style={{ width: 86 }}><span className={`sev sev-${p.sev}`}>{SEV_LABEL[p.sev]}</span></td>
                <td>{p.msg}</td>
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={2} className="muted">No problems found in the topology.</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  );
}
