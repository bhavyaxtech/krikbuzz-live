import { DurableObject } from 'cloudflare:workers';
import { parseCursor } from './cursor.js';

const matchId = 'demo';
const cacheSize = 256;

export class SingaporeRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.origin = env.MATCH.getByName(matchId);
    this.upstream = null;
    this.connecting = null;
    this.joining = 0;
    this.cursor = 0;
    this.frames = new Map();
    this.pages = new Map();
    this.live = new Map();
    // If the runtime evicts an outbound connection, clients must replay from their own cursors.
    for (const socket of ctx.getWebSockets(matchId)) this.closeClient(socket, 1012, 'Reconnect to resume');
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Upgrade required', { status: 426 });
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return new Response('Invalid origin', { status: 403 });
    const since = parseCursor(url.searchParams.get('since'));
    if (url.searchParams.get('matchId') !== matchId || since === null) {
      return new Response('Invalid match or cursor', { status: 400 });
    }
    if (this.ctx.getWebSockets(matchId).length + this.joining >= 2000) {
      return new Response('Room at capacity', { status: 503 });
    }
    this.joining += 1;
    try {
      await this.ensureUpstream();
      if (since > this.cursor && since > await this.origin.currentSequence()) {
        return new Response('Invalid match or cursor', { status: 400 });
      }
      if (!this.upstream) return new Response('Relay unavailable', { status: 503 });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [matchId]);
      this.ctx.waitUntil(this.replay(server, since, this.upstream));
      return new Response(null, { status: 101, webSocket: client, headers: { 'X-Krikbuzz-Relay': 'singapore' } });
    } finally {
      this.joining -= 1;
      this.closeIfIdle();
    }
  }

  async ensureUpstream() {
    if (this.upstream?.readyState === 1) return;
    if (!this.connecting) this.connecting = this.connectUpstream().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async connectUpstream() {
    this.cursor = await this.origin.currentSequence();
    const response = await this.origin.fetch(
      'https://krikbuzz.internal/ws?matchId=' + matchId + '&since=' + this.cursor,
      { headers: { Upgrade: 'websocket' } },
    );
    const socket = response.webSocket;
    if (!socket) throw new Error('Match room rejected the relay connection');
    this.upstream = socket;
    socket.addEventListener('message', event => this.receive(socket, event.data));
    socket.addEventListener('close', () => this.resetUpstream(socket));
    socket.addEventListener('error', () => this.resetUpstream(socket));
    socket.accept();
  }

  receive(upstream, text) {
    if (upstream !== this.upstream) return;
    try {
      const event = JSON.parse(text);
      if (event.type === 'ready') {
        if (event.seq !== this.cursor) this.resetUpstream(upstream);
        return;
      }
      if (event.type === 'ball') {
        if (event.seq <= this.cursor) return;
        if (event.seq !== this.cursor + 1) {
          this.resetUpstream(upstream);
          return;
        }
        this.cursor = event.seq;
        this.remember(event.seq, text);
      } else if (event.type === 'commentary') {
        const stored = this.frames.get(event.seq);
        if (stored) this.remember(event.seq, JSON.stringify({ ...JSON.parse(stored), commentary: event.commentary, ai: true }));
      }
      for (const [socket, cursor] of this.live) {
        if (event.type === 'ball' && event.seq <= cursor) continue;
        if (socket.readyState !== 1) {
          this.live.delete(socket);
          continue;
        }
        try {
          socket.send(text);
          if (event.type === 'ball') this.live.set(socket, event.seq);
        } catch {
          this.closeClient(socket, 1012, 'Reconnect to resume');
        }
      }
    } catch {
      this.resetUpstream(upstream);
    }
  }

  remember(seq, text) {
    if (seq <= this.cursor - cacheSize) return;
    this.frames.set(seq, text);
    if (this.frames.size > cacheSize) this.frames.delete(this.frames.keys().next().value);
  }

  async getPage(cursor, through) {
    const key = cursor + ':' + through;
    if (!this.pages.has(key)) {
      const pending = this.origin.relayReplayPage(cursor, through).finally(() => this.pages.delete(key));
      this.pages.set(key, pending);
    }
    return this.pages.get(key);
  }

  async replay(socket, cursor, upstream) {
    try {
      while (socket.readyState === 1 && upstream === this.upstream) {
        if (cursor >= this.cursor) {
          socket.send(JSON.stringify({ type: 'ready', seq: cursor }));
          this.live.set(socket, cursor);
          return;
        }
        const cached = this.frames.get(cursor + 1);
        if (cached) {
          socket.send(cached);
          cursor += 1;
          if (cursor % 64 === 0) await new Promise(resolve => setTimeout(resolve, 0));
          continue;
        }
        const page = await this.getPage(cursor, this.cursor);
        if (socket.readyState !== 1 || upstream !== this.upstream) return;
        if (!page.length) break;
        for (const [seq, text] of page) {
          if (seq !== cursor + 1) throw new Error('Missing delivery in replay');
          this.remember(seq, text);
          socket.send(text);
          cursor = seq;
        }
      }
      this.closeClient(socket, 1012, 'Reconnect to resume');
    } catch {
      this.closeClient(socket, 1012, 'Reconnect to resume');
    }
  }

  closeClient(socket, code, reason) {
    this.live.delete(socket);
    if (socket.readyState === 1 || socket.readyState === 2) {
      try { socket.close(code, reason); } catch { /* The peer already disconnected. */ }
    }
  }

  closeIfIdle() {
    if (this.joining || this.ctx.getWebSockets(matchId).some(socket => socket.readyState === 1)) return;
    if (this.upstream) this.resetUpstream(this.upstream);
  }

  resetUpstream(socket) {
    if (socket !== this.upstream) return;
    this.upstream = null;
    this.frames.clear();
    if (socket.readyState === 1) socket.close(1000, 'Relay stream ended');
    for (const client of this.ctx.getWebSockets(matchId)) this.closeClient(client, 1012, 'Reconnect to resume');
  }

  webSocketClose(socket) {
    this.closeClient(socket, 1000, 'Connection closed');
    this.closeIfIdle();
  }

  webSocketError(socket) {
    this.closeClient(socket, 1012, 'Reconnect to resume');
    this.closeIfIdle();
  }

  webSocketMessage(socket) {
    this.closeClient(socket, 1008, 'This channel only sends match events');
  }
}
