import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { CDPSession } from 'playwright';
import { WebSocket } from 'ws';

/**
 * Lightweight direct loopback CDP client that speaks directly to Chromium's
 * verified `ws://127.0.0.1:PORT/devtools/page/ID` WebSocket, eliminating
 * Playwright's intermediate driver-process JSON-RPC stdio pipe hop on hot paths
 * (form typing, touch/text input, live screencast frames, and navigation).
 */
export async function connectDirectCdp(wsUrl: string): Promise<CDPSession> {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1' || !parsed.pathname.startsWith('/devtools/')) {
    throw new Error('Direct CDP requires a loopback Chromium WebSocket endpoint.');
  }
  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off('error', onError);
      // Disable Nagle's algorithm so small CDP commands flush immediately.
      const sock = (ws as unknown as { _socket?: Socket })._socket;
      sock?.setNoDelay?.(true);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off('open', onOpen);
      reject(err);
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
  });

  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let nextId = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  const failAll = (reason: string) => {
    if (closed) return;
    closed = true;
    const err = new Error(reason);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };

  ws.on('message', raw => {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.concat(raw as Buffer[]).toString('utf8'));
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
      else entry.resolve(msg.result ?? {});
    } else if (typeof msg.method === 'string') {
      emitter.emit(msg.method, msg.params ?? {});
    }
  });

  ws.on('close', () => failAll('Session closed'));
  ws.on('error', () => failAll('Connection closed'));

  const session = {
    send(method: string, params?: Record<string, unknown>) {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('Session closed'));
      }
      const id = ++nextId;
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          ws.send(JSON.stringify(params ? { id, method, params } : { id, method }), err => {
            if (err) {
              const entry = pending.get(id);
              if (entry) { pending.delete(id); entry.reject(err); }
            }
          });
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return session;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      emitter.once(event, listener);
      return session;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
      return session;
    },
    addListener(event: string, listener: (...args: unknown[]) => void) {
      emitter.addListener(event, listener);
      return session;
    },
    removeListener(event: string, listener: (...args: unknown[]) => void) {
      emitter.removeListener(event, listener);
      return session;
    },
    async detach() {
      failAll('Session closed');
      emitter.removeAllListeners();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };

  return session as unknown as CDPSession;
}
