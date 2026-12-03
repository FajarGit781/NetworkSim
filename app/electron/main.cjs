// Electron main process: opens the GUI and starts the Linux emulation backend.
//   macOS (development): Lima VM "netsim"   -> limactl shell netsim sudo node .../agent/src/server.js
//   Windows:             WSL2 distro "NetworkSim" -> wsl -d NetworkSim -u root node /opt/netsim/agent/src/server.js
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const AGENT_PORT = 7070;
let agentProc = null;
let agentLog = [];
let win;

function agentDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'agent') : path.join(__dirname, '..', '..', 'agent');
}

function toWslPath(p) {
  // C:\Users\x\... -> /mnt/c/Users/x/...
  return '/mnt/' + p[0].toLowerCase() + p.slice(2).replace(/\\/g, '/');
}

const LIMA_VM = process.env.NETSIM_LIMA_VM || 'netsim';
const WSL_DISTRO = process.env.NETSIM_WSL_DISTRO || 'NetworkSim';
// Ubuntu WSL root filesystem used to create the private WSL2 distro on Windows.
const WSL_ROOTFS_URL = process.env.NETSIM_WSL_ROOTFS ||
  'https://cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz';
const PKGS = 'nodejs tcpdump ethtool iproute2 iputils-ping python3 iperf3 traceroute lldpd linuxptp';
// Installs only what is missing, so VMs/distros created by older versions get new dependencies.
const ENSURE_PKGS = `export DEBIAN_FRONTEND=noninteractive; missing=""; for p in ${PKGS}; do dpkg -s $p >/dev/null 2>&1 || missing="$missing $p"; done; ` +
  'if [ -n "$missing" ]; then echo "installing:$missing"; apt-get update && apt-get install -y --no-install-recommends $missing; fi; ' +
  'systemctl disable --now lldpd >/dev/null 2>&1 || true; modprobe hsr 2>/dev/null || true';

function limactlPath() {
  const bundled = app.isPackaged ? path.join(process.resourcesPath, 'lima', 'bin', 'limactl') : null;
  return [bundled, '/opt/homebrew/bin/limactl', '/usr/local/bin/limactl'].find((p) => p && fs.existsSync(p)) || null;
}

/** Run a command, streaming its output to the backend log. */
function step(cmd, args, opts = {}) {
  pushLog(`$ ${cmd} ${args.join(' ')}\n`);
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true, ...opts });
    const out = [];
    const onData = (d) => {
      // wsl.exe prints UTF-16LE
      const s = process.platform === 'win32' && d.includes(0) ? d.toString('utf16le') : d.toString();
      out.push(s); pushLog(s);
    };
    p.stdout?.on('data', onData);
    p.stderr?.on('data', onData);
    p.on('exit', (code) => resolve({ code, out: out.join('') }));
    p.on('error', (e) => { pushLog(`${e.message}\n`); resolve({ code: -1, out: e.message }); });
  });
}

async function setupMac() {
  const limactl = limactlPath();
  if (!limactl) {
    pushLog('\n!! Lima is not installed. Install it with:  brew install lima\n   then restart NetworkSim.\n');
    return null;
  }
  const list = await step(limactl, ['list', '--json']);
  const exists = list.out.split('\n').some((l) => { try { return JSON.parse(l).name === LIMA_VM; } catch { return false; } });
  if (!exists) {
    pushLog(`\n== First run: creating Linux VM "${LIMA_VM}" (downloads Ubuntu, a few minutes) ==\n`);
    const tpl = path.join(__dirname, 'lima-netsim.yaml').replace('app.asar', 'app.asar.unpacked');
    const r = await step(limactl, ['create', `--name=${LIMA_VM}`, '--tty=false', tpl]);
    if (r.code !== 0) return null;
  }
  await step(limactl, ['start', LIMA_VM, '--tty=false']);
  await step(limactl, ['shell', LIMA_VM, '--', 'sudo', 'sh', '-c', ENSURE_PKGS]);
  let server = path.join(agentDir(), 'src', 'server.js');
  if (app.isPackaged) {
    // the app bundle is not mounted in the VM: copy the agent in
    // Copy into a fresh staging dir, then swap it in: `limactl copy` into an existing directory
    // nests the folder (…/netsim-agent/agent/…), which left the backend without server.js.
    const stage = `/tmp/netsim-agent-stage-${process.pid}`;
    await step(limactl, ['shell', LIMA_VM, '--', 'rm', '-rf', stage]);
    await step(limactl, ['copy', '-r', agentDir(), `${LIMA_VM}:${stage}`]);
    await step(limactl, ['shell', LIMA_VM, '--', 'sudo', 'sh', '-c',
      `test -f ${stage}/src/server.js && rm -rf /tmp/netsim-agent && mv ${stage} /tmp/netsim-agent`]);
    server = '/tmp/netsim-agent/src/server.js';
  }
  return { cmd: limactl, args: ['shell', LIMA_VM, '--', 'sudo', 'node', server] };
}

async function setupWindows() {
  const list = await step('wsl.exe', ['-l', '-q']);
  if (list.code !== 0 && !list.out.trim()) {
    pushLog('\n!! WSL2 is not available. Open PowerShell as Administrator and run:  wsl --install\n   then reboot and start NetworkSim again.\n');
    return null;
  }
  const names = list.out.replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim());
  if (!names.includes(WSL_DISTRO)) {
    pushLog(`\n== First run: creating WSL2 distro "${WSL_DISTRO}" ==\n`);
    const dir = path.join(app.getPath('userData'), 'wsl');
    fs.mkdirSync(dir, { recursive: true });
    const tar = path.join(dir, 'rootfs.tar.gz');
    if (!fs.existsSync(tar)) {
      pushLog(`Downloading ${WSL_ROOTFS_URL}\n`);
      const r = await fetch(WSL_ROOTFS_URL);
      if (!r.ok) { pushLog(`!! Download failed: HTTP ${r.status}\n`); return null; }
      fs.writeFileSync(tar, Buffer.from(await r.arrayBuffer()));
    }
    const imp = await step('wsl.exe', ['--import', WSL_DISTRO, dir, tar, '--version', '2']);
    if (imp.code !== 0) return null;
    await step('wsl.exe', ['-d', WSL_DISTRO, '-u', 'root', '--', 'sh', '-c',
      `export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y --no-install-recommends ${PKGS}`]);
  }
  await step('wsl.exe', ['-d', WSL_DISTRO, '-u', 'root', '--', 'sh', '-c', ENSURE_PKGS]);
  const server = toWslPath(path.join(agentDir(), 'src', 'server.js'));
  return { cmd: 'wsl.exe', args: ['-d', WSL_DISTRO, '-u', 'root', '--', 'node', server] };
}

function pushLog(s) {
  agentLog.push(s);
  if (agentLog.length > 500) agentLog = agentLog.slice(-500);
  win?.webContents.send('agent-log', s);
}

async function agentAlive() {
  try {
    const r = await fetch(`http://127.0.0.1:${AGENT_PORT}/api/catalog`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

async function agentVersion() {
  try {
    const r = await fetch(`http://127.0.0.1:${AGENT_PORT}/api/health`, { signal: AbortSignal.timeout(4000) });
    return (await r.json()).version || '?';
  } catch { return null; }
}

/** Stop a backend running in the VM / WSL distro even if this app did not start it. */
function killRemoteAgent() {
  const pat = '[s]rc/server.js';
  let r;
  if (process.platform === 'darwin') {
    const limactl = limactlPath();
    if (limactl) r = spawnSync(limactl, ['shell', LIMA_VM, '--', 'sudo', 'pkill', '-INT', '-f', pat], { timeout: 8000 });
  } else if (process.platform === 'win32') {
    r = spawnSync('wsl.exe', ['-d', WSL_DISTRO, '-u', 'root', '--', 'pkill', '-INT', '-f', pat], { timeout: 8000, windowsHide: true });
  }
  return r?.status === 0;
}

async function startAgent() {
  if (await agentAlive()) {
    const v = await agentVersion();
    if (v === app.getVersion()) { pushLog(`Backend ${v} already running.\n`); return; }
    pushLog(`Backend ${v} is running but this app is ${app.getVersion()}: restarting it.\n`);
    killRemoteAgent();
    for (let i = 0; i < 20 && await agentAlive(); i++) await new Promise((r) => setTimeout(r, 500));
  }
  let c;
  if (process.platform === 'darwin') c = await setupMac();
  else if (process.platform === 'win32') c = await setupWindows();
  else c = { cmd: 'sudo', args: ['node', path.join(agentDir(), 'src', 'server.js')] };
  if (!c) return;
  pushLog(`$ ${c.cmd} ${c.args.join(' ')}\n`);
  agentProc = spawn(c.cmd, c.args, { windowsHide: true });
  agentProc.stdout.on('data', (d) => pushLog(d.toString()));
  agentProc.stderr.on('data', (d) => pushLog(d.toString()));
  agentProc.on('exit', (code) => { pushLog(`Backend exited (${code}).\n`); agentProc = null; });
  agentProc.on('error', (e) => pushLog(`Cannot start backend: ${e.message}\n`));
}

function stopAgent() {
  if (!agentProc) return;
  // SIGINT lets the agent remove namespaces; WSL/limactl forward it.
  try { agentProc.kill('SIGINT'); } catch { /* ignore */ }
  setTimeout(() => { try { agentProc?.kill('SIGKILL'); } catch { /* ignore */ } }, 2000);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 1000,
    minHeight: 640,
    title: 'NetworkSim',
    backgroundColor: '#0f1419',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true },
  });
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

ipcMain.handle('agent-url', () => `http://127.0.0.1:${AGENT_PORT}`);
ipcMain.handle('agent-log', () => agentLog.join(''));
ipcMain.handle('agent-restart', async () => { stopAgent(); await new Promise((r) => setTimeout(r, 2500)); await startAgent(); });

ipcMain.handle('save-file', async (_e, { defaultPath, filters, data }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath, filters });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, Buffer.from(data));
  return r.filePath;
});
ipcMain.handle('open-file', async (_e, { filters }) => {
  const r = await dialog.showOpenDialog(win, { filters, properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return { path: r.filePaths[0], text: fs.readFileSync(r.filePaths[0], 'utf8') };
});
ipcMain.handle('open-in-wireshark', async (_e, { data, name }) => {
  const file = path.join(os.tmpdir(), name || `netsim-${Date.now()}.pcap`);
  fs.writeFileSync(file, Buffer.from(data));
  const err = await shell.openPath(file);   // opens with the registered .pcap handler (Wireshark)
  return err ? { error: err, file } : { file };
});

// Watchdog: (re)start the backend whenever it is not answering.
let starting = false;
let quitting = false;
async function ensureAgent() {
  if (quitting || starting || agentProc) return;
  if (await agentAlive()) return;
  starting = true;
  try { await startAgent(); } finally { starting = false; }
}

// Only one NetworkSim at a time: a second launch focuses the existing window instead of
// starting (and copying) a second backend.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
});

app.whenReady().then(() => {
  createWindow();
  ensureAgent();
  setInterval(ensureAgent, 5000);
});
app.on('window-all-closed', () => app.quit());
// Cmd+Q / app.quit() do not emit window-all-closed: always stop the backend here, also one that
// survived an earlier crash, so the next launch never reuses a stale backend.
app.on('before-quit', () => {
  if (quitting) return;
  quitting = true;
  stopAgent();
  killRemoteAgent();
});
