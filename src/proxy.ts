import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { message, MAX_MESSAGE_BYTES, type Message } from './protocol.js';

interface Observer {
  fromClient(value: Message): Promise<void>;
  fromServer(value: Message): void;
  close(): void;
}

/** Each authenticated TUI connection keeps its own native app-server connection.
 * Pickers and previews can coexist without sharing initialization or request IDs. */
export async function startProxy(
  endpoint: string,
  backendToken: string | undefined,
  observe: (write: (value: Message) => Promise<void>) => Observer,
  fail: (error: unknown) => void,
) {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((_request, response) => {
    response.writeHead(403);
    response.end();
  });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const connections = new Set<() => void>();
  let closing = false;
  server.on('upgrade', (request, socket, head) => {
    const auth = Buffer.from(request.headers.authorization ?? '');
    if (
      closing ||
      request.url !== '/' ||
      request.headers.origin ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      const upstream = new WebSocket(endpoint, {
        headers: backendToken ? { authorization: `Bearer ${backendToken}` } : {},
        maxPayload: MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
      });
      client.pause();
      const observer = observe((value) => send(upstream, JSON.stringify(value)));
      let ended = false;
      const close = () => {
        if (ended) return;
        ended = true;
        observer.close();
        connections.delete(close);
        client.terminate();
        upstream.terminate();
      };
      connections.add(close);
      const error = (reason: unknown) => {
        if (!closing && !ended) fail(reason);
        close();
      };
      client.on('error', error);
      upstream.on('error', error);
      client.on('close', close);
      upstream.on('close', close);
      upstream.on('open', () => client.resume());
      let requests = 0,
        replies = 0;
      client.on('message', (data: RawData, binary: boolean) => {
        try {
          if (binary) throw new Error('Codex transport requires text messages');
          requests++;
          client.pause();
          void observer
            .fromClient(message(JSON.parse(data.toString())))
            .catch(error)
            .finally(() => {
              if (--requests === 0 && !ended) client.resume();
            });
        } catch (reason) {
          error(reason);
        }
      });
      upstream.on('message', (data: RawData, binary: boolean) => {
        try {
          if (binary) throw new Error('Codex transport requires text messages');
          const raw = data.toString();
          replies++;
          upstream.pause();
          // Native delivery comes first, even if an observer cannot map a reply.
          void send(client, raw)
            .catch(error)
            .finally(() => {
              if (--replies === 0 && !ended) upstream.resume();
            });
          observer.fromServer(message(JSON.parse(raw)));
        } catch (reason) {
          error(reason);
        }
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', fail);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Cannot open the Codex transport');
  return {
    endpoint: `ws://127.0.0.1:${address.port}`,
    token,
    async close() {
      if (closing) return;
      closing = true;
      for (const close of connections) close();
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function send(socket: WebSocket, encoded: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Codex app-server connection is closed'));
      return;
    }
    if (socket.bufferedAmount > MAX_MESSAGE_BYTES) {
      reject(new Error('Codex transport is overloaded'));
      return;
    }
    socket.send(encoded, (error) => (error ? reject(error) : resolve()));
  });
}
