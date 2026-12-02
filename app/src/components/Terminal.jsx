import { useEffect, useRef } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api } from '../api.js';

/** A device console: HiOS-style CLI (mode=cli) or Linux shell in the node namespace (mode=shell). */
export default function Terminal({ nodeId, mode, visible }) {
  const el = useRef(null);
  const fitRef = useRef(null);

  useEffect(() => {
    const term = new XTerm({
      fontFamily: 'Menlo, Consolas, "Cascadia Mono", monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: { background: '#0b0f14', foreground: '#d8dee9' },
      convertEol: false,
    });
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    term.open(el.current);
    setTimeout(() => fit.fit(), 20);
    const ws = api.ws(`/ws/console/${nodeId}?mode=${mode}`);
    ws.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    ws.onclose = () => term.write('\r\n\x1b[33m[console closed]\x1b[0m\r\n');
    ws.onopen = () => ws.send(`\x00resize:${term.cols}x${term.rows}`);
    const d = term.onData((s) => ws.readyState === 1 && ws.send(s));
    const ro = new ResizeObserver(() => {
      try { fit.fit(); } catch { /* hidden */ }
    });
    ro.observe(el.current);
    return () => { d.dispose(); ws.close(); ro.disconnect(); term.dispose(); };
  }, [nodeId, mode]);

  useEffect(() => { if (visible) setTimeout(() => { try { fitRef.current?.fit(); } catch { /* */ } }, 30); }, [visible]);

  return <div ref={el} style={{ width: '100%', height: '100%', display: visible ? 'block' : 'none' }} />;
}
