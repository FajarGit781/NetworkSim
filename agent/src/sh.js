// Helpers for running Linux networking commands (the agent runs as root).
import { execFile } from 'node:child_process';

export const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

export function run(cmd, args, { allowFail = false, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !allowFail) {
        const e = new Error(`${cmd} ${args.join(' ')} -> ${stderr.trim() || err.message}`);
        e.stderr = stderr;
        return reject(e);
      }
      resolve({ ok: !err, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

/** Run `ip ...` in the root namespace. */
export const ip = (...args) => run('ip', args);
export const ipTry = (...args) => run('ip', args, { allowFail: true });

/** Run a command inside a node's network namespace. */
export const nsRun = (ns, cmd, args, opts) => run('ip', ['netns', 'exec', ns, cmd, ...args], opts);
export const nsIp = (ns, ...args) => run('ip', ['-n', ns, ...args]);
export const nsIpTry = (ns, ...args) => run('ip', ['-n', ns, ...args], { allowFail: true });
export const nsBridge = (ns, ...args) => run('ip', ['netns', 'exec', ns, 'bridge', ...args]);
export const nsBridgeTry = (ns, ...args) =>
  run('ip', ['netns', 'exec', ns, 'bridge', ...args], { allowFail: true });

/** JSON output of `ip -j ...` inside a namespace. */
export async function nsIpJson(ns, ...args) {
  const r = await run('ip', ['-j', '-d', '-s', '-n', ns, ...args], { allowFail: true });
  try { return JSON.parse(r.stdout || '[]'); } catch { return []; }
}
