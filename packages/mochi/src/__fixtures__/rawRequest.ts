import net from 'node:net';

export interface RawResponse {
  status: number;
  head: string;
  body: string;
}

/** Sends `target` byte for byte, one byte per char code, because `fetch` and `new URL()` normalise a path before it leaves the process. */
export function rawRequest(port: number, target: string, init: { method?: string; headers?: Record<string, string>; httpVersion?: '1.0' | '1.1' } = {}): Promise<RawResponse> {
  const { method = 'GET', httpVersion = '1.1' } = init;
  const headers: Record<string, string> = { ...(httpVersion === '1.1' ? { Host: `localhost:${port}` } : {}), Connection: 'close', ...init.headers };
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`${method} ${target} HTTP/${httpVersion}\r\n${lines.join('')}\r\n`, 'latin1');
    });
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => {
      received += chunk;
      // `Connection: Upgrade` displaces `Connection: close`, so the server leaves the socket open whether or not it accepts.
      const bodyStart = received.indexOf('\r\n\r\n') + 4;
      const length = /content-length: (\d+)/i.exec(received.slice(0, bodyStart))?.[1] ?? '0';
      if (headers.Connection === 'Upgrade' && bodyStart > 3 && received.length >= bodyStart + Number(length)) {
        socket.destroy();
      }
    });
    socket.on('close', () => {
      const boundary = received.indexOf('\r\n\r\n');
      resolve({ status: Number(received.split(' ')[1]), head: received.slice(0, boundary), body: received.slice(boundary + 4) });
    });
    socket.on('error', reject);
  });
}

export const WS_UPGRADE_HEADERS: Record<string, string> = {
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version': '13',
};
