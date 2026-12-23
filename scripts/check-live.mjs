import assert from 'node:assert/strict';
import WebSocket from 'ws';

const base = new URL(process.argv[2]);
if (!['http:', 'https:'].includes(base.protocol)) throw new Error('Use an HTTP or HTTPS app URL.');
const family = Number(process.argv[3] ?? 0);
if (![0, 4, 6].includes(family)) throw new Error('Use 0 for the default route, 4 for IPv4, or 6 for IPv6.');
const ballCount = Number(process.argv[4] ?? 3);
if (!Number.isInteger(ballCount) || ballCount < 1 || ballCount > 30) throw new Error('Test between 1 and 30 live balls.');
const socketMode = process.argv[5] ?? 'default';
if (!['default', 'standard', 'hibernation', 'mixed'].includes(socketMode)) throw new Error('Invalid socket test mode.');
const headers = { 'Content-Type': 'application/json' };
const api = path => fetch(new URL(path, base), { signal: AbortSignal.timeout(15_000) });
const json = async path => {
  const response = await api(path);
  assert.equal(response.status, 200, path);
  return response.json();
};
const sockets = [];

// Ball timestamps come from the server clock, so measure this machine's offset from it instead of trusting local time.
async function measureClock() {
  let best;
  for (let sample = 0; sample < 12; sample += 1) {
    const sent = Date.now();
    const response = await api('/api/health');
    const received = Date.now();
    await response.arrayBuffer();
    const server = Number(response.headers.get('x-server-time'));
    assert.ok(server, 'The server must send X-Server-Time to measure delivery');
    const roundTrip = received - sent;
    if (!best || roundTrip < best.roundTrip) best = { offset: server - (sent + received) / 2, roundTrip };
  }
  return best;
}

function connect(since, mode = socketMode) {
  const url = new URL('/ws', base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ matchId: 'demo', since });
  if (mode !== 'default') url.searchParams.set('socket', mode);
  const socket = new WebSocket(url, { origin: base.origin, handshakeTimeout: 8000, perMessageDeflate: false, family });
  const connection = { socket, edge: '', network: '' };
  socket.on('upgrade', response => {
    connection.edge = response.headers['cf-ray']?.split('-').at(-1) ?? '';
    connection.network = response.socket.remoteFamily ?? '';
    connection.relay = response.headers['x-krikbuzz-relay'] ?? '';
    connection.mode = response.headers['x-krikbuzz-socket'] ?? 'unknown';
  });
  sockets.push(socket);
  const events = [];
  let failure;
  socket.on('error', error => { failure = error; });
  socket.on('message', message => events.push({ ...JSON.parse(message), receivedAt: Date.now() }));
  return Object.assign(connection, {
    events,
    async waitFor(predicate, timeout = 16_000) {
      const deadline = Date.now() + timeout;
      while (!events.some(predicate)) {
        if (failure) throw failure;
        if (socket.readyState === WebSocket.CLOSED) throw new Error('Socket closed before expected event');
        if (Date.now() >= deadline) throw new Error('Timed out waiting for live data');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
  });
}

try {
  assert.match(await (await api('/')).text(), /Krikbuzz Live/);
  assert.deepEqual(await json('/api/health'), { status: 'ok' });
  const clock = await measureClock();
  const { match, balls } = await json('/api/matches/demo/snapshot');
  assert.equal(balls.at(-1).seq, match.seq);
  const audience = Array.from({ length: 50 }, (_, index) => connect(
    match.seq, socketMode === 'mixed' ? ['hibernation', 'standard'][index % 2] : socketMode,
  ));
  await Promise.all(audience.map(fan => fan.waitFor(event => event.type === 'ready')));
  const readyThrough = Math.max(...audience.map(fan => fan.events.find(event => event.type === 'ready').seq));
  const first = audience[0];
  await first.waitFor(event => event.type === 'ball' && event.seq >= readyThrough + ballCount, 4000 + ballCount * 4000);
  const last = first.events.filter(event => event.type === 'ball').at(-1);
  await Promise.all(audience.map(fan => fan.waitFor(event => event.type === 'ball' && event.seq === last.seq)));
  const ordered = Array.from({ length: last.seq - readyThrough }, (_, index) => readyThrough + index + 1);
  for (const fan of audience) {
    assert.deepEqual(
      fan.events.filter(event => event.type === 'ball' && event.seq > readyThrough && event.seq <= last.seq).map(event => event.seq),
      ordered,
      'Every fan must receive the same delivery sequence once and in order',
    );
  }
  const clockAfter = await measureClock();
  assert.ok(Math.abs(clockAfter.offset - clock.offset) < 100 + (clock.roundTrip + clockAfter.roundTrip) / 2,
    'The local clock moved during the run, so its delivery times are unreliable');
  if (clockAfter.roundTrip < clock.roundTrip) Object.assign(clock, clockAfter);
  const latencyOf = ball => Math.round(ball.receivedAt + clock.offset - ball.timestamp);
  const deliveries = [];
  const maxByMode = {};
  const maxByRoute = {};
  const routeFor = fan => [fan.network, fan.edge, fan.relay, fan.mode].filter(Boolean).join(' ') || 'unknown';
  for (let seq = readyThrough + 1; seq <= last.seq; seq += 1) {
    const received = audience.map(fan => fan.events.find(event => event.type === 'ball' && event.seq === seq));
    assert.ok(received.every(Boolean), 'Every fan must get every new ball');
    assert.ok(received.every(ball => ball.timestamp === received[0].timestamp), 'Ball timestamps must be consistent');
    const latencies = received.map(latencyOf).sort((a, b) => a - b);
    assert.ok(latencies[0] >= -clock.roundTrip, 'A ball arrived before it was created, so the clock measurement is wrong');
    for (const [index, ball] of received.entries()) {
      const fan = audience[index];
      const route = routeFor(fan);
      const latency = latencyOf(ball);
      maxByMode[fan.mode] = Math.max(maxByMode[fan.mode] ?? 0, latency);
      maxByRoute[route] = Math.max(maxByRoute[route] ?? 0, latency);
    }
    const lastArrival = latencies.at(-1);
    const spread = lastArrival - latencies[0];
    deliveries.push({ seq, lastArrival, spread, late: latencies.filter(ms => ms > 1000).length });
    const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1];
    console.log(`Ball ${seq}: first client ${latencies[0]} ms, p95 ${p95} ms, slowest ${lastArrival} ms, arrival spread ${spread} ms`);
  }

  first.socket.close();
  const since = last.seq;
  await audience[1].waitFor(event => event.type === 'ball' && event.seq === since + 2);
  const returning = connect(since, socketMode === 'mixed' ? first.mode : socketMode);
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
  const routes = {};
  for (const fan of audience) {
    const route = routeFor(fan);
    routes[route] = (routes[route] ?? 0) + 1;
  }
  console.log(JSON.stringify({
    clockOffsetMs: Math.round(clock.offset), clockRoundTripMs: clock.roundTrip,
    clients: audience.length, liveBallsPerClient: last.seq - readyThrough,
    lateDeliveries: deliveries.reduce((n, ball) => n + ball.late, 0),
    onTimeBalls: deliveries.filter(ball => !ball.late).length,
    maxDeliveryMs: Math.max(...deliveries.map(ball => ball.lastArrival)),
    maxArrivalSpreadMs: Math.max(...deliveries.map(ball => ball.spread)),
    routes, maxByMode, maxByRoute, replayed: replay.length, scoreAnswer: true, adminRequiresAuth: true,
  }));
  assert.ok(deliveries.every(ball => ball.lastArrival <= 1000), 'Every live ball must reach all clients within one second of creation');
} finally {
  for (const socket of sockets) socket.terminate();
}
