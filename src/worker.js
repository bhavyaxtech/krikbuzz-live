import { DurableObject } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createMatchServer } from './match-service.js';
import { makeGemini, makeWorkersAI } from './ai.js';
import { initializeStore, matchState, readBall } from './store.js';
import { parseCursor } from './cursor.js';
export { SingaporeRelay } from './singapore-relay.js';

const id = 'demo';
// Leave 550 ms of scheduling headroom before the three-second delivery target.
const interval = 2450;
const replayBatch = 64;
const replayCacheSize = 256;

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
    this.alarmScheduled = false;
    this.alarmCheck = null;
    this.readySockets = new Set(ctx.getWebSockets(id).filter(socket => socket.deserializeAttachment()?.ready));
    this.replayFrames = new Map();
    this.standardSockets = new Set();
    this.defaultSocketMode = env.LIVE_SOCKET_MODE === 'standard' ? 'standard' : 'hibernation';
    this.readReplay = this.db.prepare('SELECT seq, payload, ai_line FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq LIMIT ?');
    const row = this.db.prepare('SELECT payload FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 1').get(id);
    const lastBall = row && readBall(row);
    this.lastBallAt = lastBall?.timestamp ?? 0;
    this.latestSeq = lastBall?.seq ?? 0;
    this.ctx.blockConcurrencyWhile(async () => {
      const geminiModel = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
      const workersModel = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
      const generate = makeGemini(env.GEMINI_API_KEY, geminiModel) ?? makeWorkersAI(env.AI, workersModel);
      const aiChoiceScope = env.GEMINI_API_KEY ? 'v1:' + geminiModel : 'workers-ai:v1:' + workersModel;
      const admin = env.ADMIN_EMAIL && env.ADMIN_PASSWORD
        ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD }
        : undefined;
      this.match = await createMatchServer({
        database: this.db, generate, admin, aiChoiceScope,
        hubFactory: () => ({ broadcast: (matchId, event) => this.broadcast(matchId, event) }),
        backgroundTask: promise => ctx.waitUntil(promise),
      });
      this.latestSeq = matchState(this.db, id).seq;
      this.handleAPI = httpServerHandler(this.match.server).fetch;
    });
  }

  cacheFrame(seq, message) {
    if (seq <= this.latestSeq - replayCacheSize) return;
    this.replayFrames.set(seq, message);
    if (this.replayFrames.size > replayCacheSize) this.replayFrames.delete(this.replayFrames.keys().next().value);
  }

  broadcast(matchId, event) {
    if (matchId !== id) return;
    const message = JSON.stringify(event);
    if (event.type === 'ball') {
      this.latestSeq = event.seq;
      this.cacheFrame(event.seq, message);
    } else if (event.type === 'commentary') {
      this.replayFrames.delete(event.seq);
    }
    for (const socket of this.readySockets) {
      if (socket.readyState !== 1) {
        this.readySockets.delete(socket);
        continue;
      }
      try {
        if (socket.bufferedAmount > 1024 * 1024) socket.close(1013, 'Reconnect to replay');
        else socket.send(message);
      } catch {
        this.readySockets.delete(socket);
      }
    }
  }

  async replay(socket, since, mode) {
    let last = since;
    try {
      while (socket.readyState === 1) {
        if (last === this.latestSeq) {
          if (mode === 'hibernation') socket.serializeAttachment({ ready: true });
          socket.send(JSON.stringify({ type: 'ready', seq: last }));
          this.readySockets.add(socket);
          return;
        }
        const rows = this.readReplay.all(id, last, replayBatch);
        if (!rows.length) {
          socket.close(1011, 'Replay cursor unavailable');
          return;
        }
        for (const row of rows) {
          let message = this.replayFrames.get(row.seq);
          if (message === undefined) {
            message = JSON.stringify(readBall(row));
            this.cacheFrame(row.seq, message);
          }
          socket.send(message);
          last = row.seq;
        }
        if (last !== this.latestSeq) await new Promise(resolve => setTimeout(resolve, 0));
      }
    } catch {
      if (socket.readyState === 1) socket.close(1011, 'Reconnect to replay');
    }
  }

  currentSequence() {
    return this.latestSeq;
  }

  relayReplayPage(since, through) {
    return this.db.prepare('SELECT seq, payload, ai_line FROM balls WHERE match_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?')
      .all(id, since, through, replayBatch)
      .map(row => [row.seq, this.replayFrames.get(row.seq) ?? JSON.stringify(readBall(row))]);
  }

  overdue() {
    return Date.now() - this.lastBallAt > interval + 500;
  }

  async checkAlarm() {
    // A failed alarm retries with exponential backoff and holds back newer alarms, so an overdue ball is delivered here.
    if (this.overdue()) await this.deliver();
    else if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + interval);
    this.alarmScheduled = true;
  }

  async fetch(request) {
    if (!this.alarmScheduled || this.overdue()) {
      // Concurrent joins can share the check. Healthy upgrades need no alarm storage read.
      this.alarmCheck ??= this.checkAlarm()
        .catch(error => console.warn('Match recovery:', error.message))
        .finally(() => { this.alarmCheck = null; });
      await this.alarmCheck;
    }
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return this.handleAPI(request);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Upgrade required', { status: 426 });
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Invalid origin', { status: 403 });
    const since = parseCursor(url.searchParams.get('since'));
    if (url.searchParams.get('matchId') !== id || since === null || since > this.latestSeq) {
      return new Response('Invalid match or cursor', { status: 400 });
    }
    if (this.ctx.getWebSockets(id).length + this.standardSockets.size >= 2000) {
      return new Response('Room is at capacity', { status: 503 });
    }
    const mode = url.searchParams.get('socket') ?? this.defaultSocketMode;
    if (mode !== 'standard' && mode !== 'hibernation') return new Response('Invalid socket mode', { status: 400 });
    const [client, server] = Object.values(new WebSocketPair());
    if (mode === 'standard') {
      server.accept();
      this.standardSockets.add(server);
      const cleanup = () => {
        this.standardSockets.delete(server);
        this.readySockets.delete(server);
      };
      server.addEventListener('close', cleanup);
      server.addEventListener('error', cleanup);
      server.addEventListener('message', () => server.close(1008, 'This channel only sends match events'));
    } else {
      this.ctx.acceptWebSocket(server, [id]);
      server.serializeAttachment({ ready: false });
    }
    this.ctx.waitUntil(this.replay(server, since, mode));
    return new Response(null, { status: 101, webSocket: client, headers: { 'X-Krikbuzz-Socket': mode } });
  }

  alarm() {
    return this.deliver();
  }

  async deliver() {
    const now = Date.now();
    if (now - this.lastBallAt >= interval - 100) this.lastBallAt = this.match.tick().timestamp;
    await this.ctx.storage.setAlarm(this.lastBallAt + interval);
    this.alarmScheduled = true;
    if (now >= this.nextCleanup) {
      this.match.cleanSessions();
      this.nextCleanup = now + 60_000;
    }
    if (now >= this.nextCommentary) {
      this.nextCommentary = now + 6000;
      this.match.updateCommentary();
    }
  }

  webSocketClose(socket) {
    this.readySockets.delete(socket);
    if (socket.readyState === 2) socket.close(1000, 'Connection closed');
  }

  webSocketError(socket) {
    this.readySockets.delete(socket);
  }

  webSocketMessage(socket) {
    socket.close(1008, 'This channel only sends match events');
  }
}

export default {
  async fetch(request, env) {
    const { hostname, pathname } = new URL(request.url);
    if (pathname !== '/ws' && !pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const useRelay = request.cf?.colo === 'SIN' && env.SINGAPORE_RELAY === 'true'
      || hostname === '127.0.0.1' && env.SINGAPORE_RELAY === 'local';
    if (pathname === '/ws' && useRelay && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      try {
        const relay = env.SINGAPORE.get(env.SINGAPORE.idFromName(id), { locationHint: 'apac-se' });
        const response = await relay.fetch(request);
        if (response.status < 500) return response;
      } catch {
        // The origin remains available if the regional relay cannot accept a new socket.
      }
    }
    return env.MATCH.getByName(id).fetch(request);
  },
};
