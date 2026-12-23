import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createMatchServer } from './match-service.js';
import { makeGemini } from './ai.js';
import { initializeStore, matchState, readBall } from './store.js';
import { parseCursor } from './cursor.js';

const id = 'demo';
const interval = 2900;

function edgeDatabase(storage) {
  const sql = storage.sql;
  return initializeStore({
    edge: true,
    exec: (statement) => sql.exec(statement).toArray(),
    transactionSync: (work) => storage.transactionSync(work),
    prepare(statement) {
      return {
        all: (...args) => sql.exec(statement, ...args).toArray(),
        get: (...args) => sql.exec(statement, ...args).toArray()[0],
        run: (...args) => {
          const result = sql.exec(statement, ...args);
          result.toArray();
          return { changes: result.rowsWritten };
        },
      };
    },
  });
}

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = edgeDatabase(ctx.storage);
    this.nextCleanup = Date.now() + 60_000;
    this.nextCommentary = 0;
    const lastBall = this.db.prepare('SELECT payload FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1').get(id);
    this.lastBallAt = lastBall ? readBall(lastBall).timestamp : 0;
    this.ctx.blockConcurrencyWhile(async () => {
      const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
      const generate = makeGemini(env.GEMINI_API_KEY, model);
      const admin = env.ADMIN_EMAIL && env.ADMIN_PASSWORD
        ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }
        : undefined;
      this.match = await createMatchServer({
        database: this.db, generate, admin, aiChoiceScope: 'v1:' + model,
        hubFactory: () => ({ broadcast: (matchId, event) => this.broadcast(matchId, event) }),
        backgroundTask: promise => ctx.waitUntil(promise),
      });
      this.handleAPI = httpServerHandler(this.match.server).fetch;
    });
  }

  broadcast(matchId, event) {
    const message = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets(matchId)) {
      if (socket.readyState !== 1 || !socket.deserializeAttachment()?.ready) continue;
      try {
        if (socket.bufferedAmount > 1024 * 1024) socket.close(1013, 'Reconnect to replay');
        else socket.send(message);
      } catch {
        // A disconnected client will resume from its last received sequence.
      }
    }
  }

  async replay(socket, since) {
    const query = this.db.prepare('SELECT payload, ai_line FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT 128');
    let last = since;
    try {
      while (socket.readyState === 1) {
        const rows = query.all(id, last);
        if (!rows.length) {
          socket.serializeAttachment({ ready: true });
          socket.send(JSON.stringify({ type: 'ready', seq: last }));
          return;
        }
        for (const row of rows) {
          const ball = readBall(row);
          socket.send(JSON.stringify(ball));
          last = ball.seq;
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    } catch {
      if (socket.readyState === 1) socket.close(1011, 'Reconnect to replay');
    }
  }

  async fetch(request) {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + interval);
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return this.handleAPI(request);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Upgrade required', { status: 426 });
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Invalid origin', { status: 403 });
    const since = parseCursor(url.searchParams.get('since'));
    if (url.searchParams.get('matchId') !== id || since === null || since > matchState(this.db, id).seq) {
      return new Response('Invalid match or cursor', { status: 400 });
    }
    if (this.ctx.getWebSockets(id).length >= 2000) return new Response('Room is at capacity', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [id]);
    server.serializeAttachment({ ready: false });
    this.ctx.waitUntil(this.replay(server, since));
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    const now = Date.now();
    if (now >= this.nextCleanup) {
      this.match.cleanSessions();
      this.nextCleanup = now + 60_000;
    }
    if (now - this.lastBallAt >= interval - 100) this.lastBallAt = this.match.tick().timestamp;
    await this.ctx.storage.setAlarm(this.lastBallAt + interval);
    if (now >= this.nextCommentary) {
      this.nextCommentary = now + 6000;
      this.match.updateCommentary();
    }
  }

  webSocketMessage(socket) {
    socket.close(1008, 'This channel only sends match events');
  }
}

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/ws' || pathname.startsWith('/api/')) {
      return env.MATCH.getByName(id).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
};
