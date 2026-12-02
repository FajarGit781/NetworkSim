// Client for the emulation agent.
let BASE = 'http://127.0.0.1:7070';

export async function initApi() {
  if (window.netsim) BASE = await window.netsim.agentUrl();
  return BASE;
}

async function req(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

export const api = {
  health: () => req('GET', '/api/health'),
  catalog: () => req('GET', '/api/catalog'),
  lab: () => req('GET', '/api/lab'),
  sync: (topo) => req('PUT', '/api/lab', topo),
  stop: () => req('DELETE', '/api/lab'),
  linkState: (id, up) => req('POST', `/api/links/${id}/state`, { up }),
  status: (id) => req('GET', `/api/nodes/${id}/status`),
  app: (id, cmd) => req('POST', `/api/nodes/${id}/app`, cmd),
  alarms: () => req('GET', '/api/alarms'),
  ackAlarm: (id) => req('POST', '/api/alarms/ack', { id }),
  lre: (id) => req('GET', `/api/nodes/${id}/lre`),
  ifaces: (id) => req('GET', `/api/nodes/${id}/ifaces`),
  ws: (path) => new WebSocket(BASE.replace(/^http/, 'ws') + path),
};
