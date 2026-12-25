import net from 'node:net';

export interface RawResponse {
  status: number;
  headers: Headers;
  body: string;
}

/** Sends `target` byte for byte, because `fetch` and `new URL()` normalise a path before it leaves the process. */
export function rawRequest(port: number, target: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<RawResponse> {
  const headers: Record<string, string> = { Host: `localhost:${port}`, Connection: 'close', ...init.headers };
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`${init.method ?? 'GET'} ${target} HTTP/1.1\r\n${lines.join('')}\r\n`, 'latin1');
    });
    let received = '';
    socket.setEncoding('latin1');
    socket.on('data', (chunk) => {
      received += chunk;
      // An upgrade request displaces `Connection: close`, so the server keeps the socket open whether or not it accepts.
      if (headers.Connection === 'Upgrade' && received.includes('\r\n\r\n')) {
        socket.destroy();
      }
    });
    socket.on('close', () => {
      const [head = '', ...rest] = received.split('\r\n\r\n');
      const [statusLine = '', ...headerLines] = head.split('\r\n');
      resolve({
        status: Number(statusLine.split(' ')[1]),
        headers: new Headers(headerLines.map((line): [string, string] => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()])),
        body: rest.join('\r\n\r\n'),
      });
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
