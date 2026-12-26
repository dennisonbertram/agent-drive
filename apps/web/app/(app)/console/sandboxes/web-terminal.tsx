'use client';

import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { vaultRequest } from '@/src/console/vault';

type State = { phase: 'connecting' | 'open' | 'closed'; message: string };
const CONNECTING: State = { phase: 'connecting', message: 'Connecting…' };
const IDLE_MS = 30 * 60_000;
const INPUT_EVENTS = ['keydown', 'input', 'paste', 'pointerdown', 'wheel'];

/**
 * A shell in the sandbox. The protocol is the one in infra/sandbox-image/daemon/ad-sandboxd.mjs:
 * text frames are JSON messages and binary frames are terminal bytes. The shell runs in tmux, so
 * reconnecting returns to the same session. An open shell keeps the sandbox from stopping when idle,
 * so it opens only when asked and closes after 30 minutes without input.
 */
export function WebTerminal({ sandboxId, name }: { sandboxId: string; name: string }) {
  const host = useRef<HTMLDivElement>(null);
  const reconnect = useRef<HTMLButtonElement>(null);
  const disconnect = useRef<(message: string) => void>(() => undefined);
  /** 0 until the user opens the terminal. */
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State>(CONNECTING);

  useEffect(() => {
    if (!attempt) return;
    // The button that was pressed may be gone; keep keyboard focus in the terminal's controls.
    if (document.activeElement === document.body) reconnect.current?.focus();
    let ended = false;
    let socket: WebSocket | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const cleanup: (() => void)[] = [() => clearTimeout(idle)];
    /** Ends this attempt. The first reason is the one shown. */
    const close = (message: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(idle);
      socket?.close();
      setState({ phase: 'closed', message });
    };
    disconnect.current = close;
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
      const live = new WebSocket(url, [`ad-ticket.${token}`]);
      socket = live;
      live.binaryType = 'arraybuffer';
      cleanup.push(() => live.close());
      const send = (message: unknown) => {
        if (live.readyState === WebSocket.OPEN) live.send(JSON.stringify(message));
      };
      const type = (bytes: Uint8Array<ArrayBuffer>) => {
        // An empty frame would mean end of input.
        if (bytes.length && live.readyState === WebSocket.OPEN) live.send(bytes);
      };
      const encoder = new TextEncoder();
      let reason = '';
      // Counted from DOM events, because xterm's onData also carries its own replies to programs.
      const active = () => {
        clearTimeout(idle);
        if (!ended)
          idle = setTimeout(
            () => close('Disconnected after 30 min of inactivity — Reconnect'),
            IDLE_MS,
          );
      };
      const listen = { capture: true, passive: true };
      for (const event of INPUT_EVENTS) element.addEventListener(event, active, listen);
      cleanup.push(() => {
        for (const event of INPUT_EVENTS) element.removeEventListener(event, active, listen);
      });
      live.onopen = () => {
        if (ended) return;
        active();
        fit.fit();
        send({ type: 'exec', cols: terminal.cols, rows: terminal.rows });
        setState({ phase: 'open', message: 'Connected' });
        const focused = document.activeElement;
        if (!focused || focused === document.body || focused === reconnect.current)
          terminal.focus();
      };
      live.onmessage = ({ data }: MessageEvent<ArrayBuffer | string>) => {
        if (typeof data !== 'string') return terminal.write(new Uint8Array(data));
        const message = JSON.parse(data) as { type: string };
        if (message.type === 'exit') reason = 'The shell ended.';
        if (message.type === 'error') reason = 'The shell could not be started.';
      };
      live.onclose = () => close(reason || 'The connection was lost.');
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

  const connect = () => {
    setState(CONNECTING);
    setAttempt((value) => value + 1);
  };

  if (!attempt)
    return (
      <section className="sbx-terminal sbx-terminal-off" aria-label={`Web Terminal for ${name}`}>
        {/* The page's focus ring is ink, which does not show on this dark panel. */}
        <button
          type="button"
          className="button primary"
          style={{ outlineColor: 'var(--bg, #fff)' }}
          onClick={connect}
        >
          Open terminal
        </button>
      </section>
    );
  return (
    <section className="sbx-terminal" aria-label={`Web Terminal for ${name}`}>
      <div className="sbx-terminal-head">
        <span>agent@{name} · Ctrl + . leaves the terminal</span>
        <span className="sbx-terminal-state">
          <span role="status">{state.message}</span>
          {state.phase !== 'closed' && (
            <button
              type="button"
              className="sbx-code-button"
              aria-label="Disconnect the terminal"
              onClick={() => {
                // This button goes away, so its focus moves to the one that stays.
                reconnect.current?.focus();
                disconnect.current('Disconnected');
              }}
            >
              Disconnect
            </button>
          )}
          <button
            ref={reconnect}
            type="button"
            className="sbx-code-button"
            aria-label="Reconnect the terminal"
            onClick={connect}
          >
            Reconnect
          </button>
        </span>
      </div>
      <div ref={host} className="sbx-terminal-body" data-testid="web-terminal" />
    </section>
  );
}
