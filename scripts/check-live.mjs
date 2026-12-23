import assert from 'node:assert/strict';
import WebSocket from 'ws';

const base = new URL(process.argv[2]);
if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Use an HTTP or HTTPS app URL.');
const headers = { 'Content-Type': 'application/json' };
const api = path => fetch(new URL(path, base), { signal: AbortSignal.timeout(15_000) });
const json = async path => {
  const response = await api(path);
  assert.equal(response.status, 200, path);
  return response.json();
};
const sockets = [];

function connect(since) {
  const url = new URL('/ws', base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ matchId: 'demo', since });
  const socket = new WebSocket(url, { origin: base.origin, handshakeTimeout: 8000, perMessageDeflate: false });
  sockets.push(socket);
  const events = [];
  let failure;
  socket.on('error', error => { failure = error; });
  socket.on('message', message => events.push({ ...JSON.parse(message), receivedAt: Date.now() }));
  return {
    socket, events,
    async waitFor(predicate) {
      const deadline = Date.now() + 16_000;
      while (!events.some(predicate)) {
        if (failure) throw failure;
        if (socket.readyState === WebSocket.CLOSED) throw new Error('Socket closed before expected event');
        if (Date.now() >= deadline) throw new Error('Timed out waiting for live data');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
  };
}

try {
  assert.match(await (await api('/')).text(), /Krikbuzz Live/);
  assert.deepEqual(await json('/api/health'), { status: 'ok' });
  const { match, balls } = await json('/api/matches/demo/snapshot');
  assert.equal(balls.at(-1).seq, match.seq);
  const audience = Array.from({ length: 50 }, () => connect(match.seq));
  await Promise.all(audience.map(fan => fan.waitFor(event => event.type === 'ready')));
  const readyThrough = Math.max(...audience.map(fan => fan.events.find(event => event.type === 'ready').seq));
  const first = audience[0];
  await first.waitFor(event => event.type === 'ball' && event.seq >= readyThrough + 3);
  const last = first.events.filter(event => event.type === 'ball').at(-1);
  await Promise.all(audience.map(fan => fan.waitFor(event => event.type === 'ball' && event.seq === last.seq)));
  const spreads = [];
  for (let seq = readyThrough + 1; seq <= last.seq; seq += 1) {
    const receptionTimes = audience.map(fan => fan.events.find(event => event.type === 'ball' && event.seq === seq)?.receivedAt);
    assert.ok(receptionTimes.every(Number.isFinite), 'Every fan must get every new ball');
    const spread = Math.max(...receptionTimes) - Math.min(...receptionTimes);
    spreads.push({ seq, spread });
    const sorted = receptionTimes.sort((a, b) => a - b);
    const p95 = sorted[Math.floor((sorted.length - 1) * 0.95)] - sorted[0];
    console.log('Ball ' + seq + ': ' + spread + ' ms arrival spread, ' + p95 + ' ms to reach 95%');
  }

  first.socket.close();
  const since = last.seq;
  await audience[1].waitFor(event => event.type === 'ball' && event.seq === since + 2);
  const returning = connect(since);
  await returning.waitFor(event => event.type === 'ready');
  const replay = returning.events.slice(0, returning.events.findIndex(event => event.type === 'ready'));
  assert.ok(replay.length >= 2);
  assert.deepEqual(replay.map(ball => ball.seq), replay.map((_, index) => since + index + 1));
  const replayHttp = await json('/api/matches/demo/balls?since=' + since);
  assert.deepEqual(replayHttp.balls.slice(0, replay.length).map(ball => ball.seq), replay.map(ball => ball.seq));

  const answer = await fetch(new URL('/api/matches/demo/ask', base), {
    method: 'POST', headers, body: JSON.stringify({ question: 'What is the current score?' }),
  });
  assert.equal(answer.status, 200);
  assert.match((await answer.json()).answer, /\d+\/\d+ after \d+\.\d+ overs/);
  const forbidden = await fetch(new URL('/api/matches/demo/simulate', base), { method: 'POST', headers, body: '{}' });
  assert.equal(forbidden.status, 401);
  console.log(JSON.stringify({ clients: audience.length, liveBallsPerClient: last.seq - readyThrough, maxArrivalSpreadMs: Math.max(...spreads.map(ball => ball.spread)), replayed: replay.length, scoreAnswer: true, adminRequiresAuth: true }));
  assert.ok(spreads.every(ball => ball.spread < 1000), 'Every live ball must reach all clients within a one-second arrival window');
} finally {
  for (const socket of sockets) socket.terminate();
}
