'use client';

import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { vaultRequest } from '@/src/console/vault';

type State = { phase: 'connecting' | 'open' | 'closed'; message: string };
const CONNECTING: State = { phase: 'connecting', message: 'Connecting…' };

/**
 * A shell in the sandbox. The protocol is the one in infra/sandbox-image/daemon/ad-sandboxd.mjs:
 * text frames are JSON messages and binary frames are terminal bytes. The shell runs in tmux, so
 * reconnecting returns to the same session.
 */
export function WebTerminal({ sandboxId, name }: { sandboxId: string; name: string }) {
  const host = useRef<HTMLDivElement>(null);
  const reconnect = useRef<HTMLButtonElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>(CONNECTING);

  useEffect(() => {
    let ended = false;
    const cleanup: (() => void)[] = [];
    const close = (message: string) => {
      if (!ended) setState({ phase: 'closed', message });
    };
    void (async () => {
      // xterm needs a real browser window, so it is never loaded on the server.
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        document.fonts.ready,
      ]);
      const element = host.current;
      if (ended || !element) return;
      const style = getComputedStyle(element);
      const terminal = new Terminal({
        cursorBlink: true,
        fontFamily: style.fontFamily,
        fontSize: 13,
        minimumContrastRatio: 4.5,
        screenReaderMode: true,
        theme: { background: style.backgroundColor, foreground: style.color },
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(element);
      fit.fit();
      cleanup.push(() => terminal.dispose());
      // The shell needs Tab, so keyboard users get another way out of the terminal.
      terminal.attachCustomKeyEventHandler((event) => {
        if (!event.ctrlKey || event.key !== '.') return true;
        event.preventDefault();
        if (event.type === 'keydown') reconnect.current?.focus();
        return false;
      });

      const { url, token } = (await vaultRequest(`sandboxes/${sandboxId}/connect`, 'POST', {
        mode: 'shell',
      })) as { url: string; token: string };
      if (ended) return;
      const socket = new WebSocket(url, [`ad-ticket.${token}`]);
      socket.binaryType = 'arraybuffer';
      cleanup.push(() => socket.close());
      const send = (message: unknown) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      };
      const type = (bytes: Uint8Array<ArrayBuffer>) => {
        // An empty frame would mean end of input.
        if (bytes.length && socket.readyState === WebSocket.OPEN) socket.send(bytes);
      };
      const encoder = new TextEncoder();
      let reason = '';
      socket.onopen = () => {
        fit.fit();
        send({ type: 'exec', cols: terminal.cols, rows: terminal.rows });
        setState({ phase: 'open', message: 'Connected' });
        terminal.focus();
      };
      socket.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
        if (typeof data !== 'string') return terminal.write(new Uint8Array(data));
        const message = JSON.parse(data) as { type: string };
        if (message.type === 'exit') reason = 'The shell ended.';
        if (message.type === 'error') reason = 'The shell could not be started.';
      };
      socket.onclose = () => close(reason || 'The connection was lost.');
      terminal.onData((text) => type(encoder.encode(text)));
      // Some mouse reports are raw bytes, not text.
      terminal.onBinary((text) => type(Uint8Array.from(text, (char) => char.charCodeAt(0))));
      terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
      const observer = new ResizeObserver(() => requestAnimationFrame(() => !ended && fit.fit()));
      observer.observe(element);
      cleanup.push(() => observer.disconnect());
    })().catch((error: unknown) =>
      close(error instanceof Error ? error.message : 'The terminal could not be opened.'),
    );
    return () => {
      ended = true;
      for (const undo of cleanup.reverse()) undo();
    };
  }, [sandboxId, attempt]);

  return (
    <section className="sbx-terminal" aria-label={`Web Terminal for ${name}`}>
      <div className="sbx-terminal-head">
        <span>agent@{name} · Ctrl + . leaves the terminal</span>
        <span className="sbx-terminal-state">
          <span role="status">{state.message}</span>
          <button
            ref={reconnect}
            type="button"
            className="sbx-code-button"
            aria-label="Reconnect the terminal"
            onClick={() => {
              setState(CONNECTING);
              setAttempt((value) => value + 1);
            }}
          >
            Reconnect
          </button>
        </span>
      </div>
      <div ref={host} className="sbx-terminal-body" data-testid="web-terminal" />
    </section>
  );
}
