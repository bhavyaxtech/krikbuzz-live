import { WebSocket, WebSocketServer } from 'ws';
import { matchState, readBall } from './store.js';

export function parseCursor(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

export function makeHub(server, db) {
  const hub = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const rooms = new Map();
  const replay = db.prepare('SELECT payload, ai_line FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT 128');

  server.on('upgrade', (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const cursor = parseCursor(url.searchParams.get('since'));
    const id = url.searchParams.get('matchId');
    const match = url.pathname === '/ws' && id && matchState(db, id);
    const origin = request.headers.origin;
    let sameOrigin = !origin;
    if (origin) {
      try { sameOrigin = new URL(origin).host === request.headers.host; } catch { /* malformed origin */ }
    }
    if (!sameOrigin || !match || cursor === null || cursor > match.seq || hub.clients.size >= 2000) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    hub.handleUpgrade(request, socket, head, ws => {
      const room = rooms.get(id) ?? new Set();
      rooms.set(id, room);
      ws.alive = true;
      ws.on('error', () => ws.terminate());
      ws.on('pong', () => { ws.alive = true; });
      ws.on('close', () => room.delete(ws));
      let last = cursor;

      function catchUp() {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 1024 * 1024) {
          setTimeout(catchUp, 50).unref();
          return;
        }
        const batch = replay.all(id, last);
        if (!batch.length) {
          room.add(ws);
          ws.send(JSON.stringify({ type: 'ready', seq: last }));
          return;
        }
        for (const row of batch) {
          const ball = readBall(row);
          ws.send(JSON.stringify(ball));
          last = ball.seq;
        }
        setImmediate(catchUp);
      }
      catchUp();
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of hub.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 25_000).unref();

  return {
    broadcast(id, event) {
      const room = rooms.get(id);
      if (!room?.size) return;
      const data = JSON.stringify(event);
      for (const ws of room) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        if (ws.bufferedAmount > 1024 * 1024) ws.terminate();
        else ws.send(data);
      }
    },
    close() {
      clearInterval(heartbeat);
      for (const ws of hub.clients) ws.terminate();
      hub.close();
    },
  };
}
