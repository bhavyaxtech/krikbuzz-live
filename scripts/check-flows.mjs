import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { bucketOf, buckets, pointsFor } from '../src/cricket.js';

const base = new URL(process.argv[2]);
const root = '/api/matches/demo';
const run = randomBytes(4).toString('hex');

async function request(path, { body, token } = {}) {
  const response = await fetch(new URL(path, base), {
    method: body ? 'POST' : 'GET',
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, data: await response.json() };
}

function listen(since) {
  const url = new URL(`/ws?matchId=demo&since=${since}`, base);
  url.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url, { origin: base.origin, handshakeTimeout: 8000 });
  const events = [];
  let failure;
  socket.on('message', message => events.push(JSON.parse(message)));
  socket.on('error', error => { failure = error; });
  return {
    socket, events,
    async waitFor(predicate, timeout, label) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const event = events.find(predicate);
        if (event) return event;
        if (failure) throw failure;
        if (Date.now() >= deadline || socket.readyState === WebSocket.CLOSED) throw new Error(`Did not receive ${label}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
  };
}

async function fan(name) {
  const { status, data } = await request('/api/auth/signup', { body: {
    name: `${name} ${run}`, email: `${name.toLowerCase()}-${run}@example.test`, password: randomBytes(18).toString('base64url'),
  } });
  assert.equal(status, 201, 'Fan signup');
  assert.equal(data.user.role, 'fan');
  return { ...data, name: data.user.name };
}

async function predictions(fans, browser) {
  const ball = event => event.type === 'ball';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { prediction: target } = (await request('/api/matches')).data.matches[0];
    const on = event => ball(event) && event.innings === target.innings && event.over === target.over;
    const picks = [buckets[attempt % 3], buckets[(attempt + 1) % 3]];
    const pick = (user, bucket) => request(`${root}/predictions`, { token: user.token, body: { ...target, bucket } });
    const saved = await Promise.all(fans.map((user, index) => pick(user, picks[index])));
    if (saved.some(({ status }) => status === 409)) continue;
    assert.deepEqual(saved.map(({ status }) => status), [201, 201], 'Both picks are saved before the over');
    const again = await pick(fans[0], picks[0]);
    assert.equal(again.status, 409, 'A second pick is rejected');
    const next = await browser.waitFor(event => on(event) || ball(event) && event.innings > target.innings, 60_000, 'the predicted over');
    if (!on(next)) continue;
    const late = await pick(fans[0], picks[0]);
    assert.equal(late.status, 409);
    assert.match(late.data.error, /locked/, 'The over locks on its first delivery');
    const end = await browser.waitFor(event => on(event) && event.overResult, 60_000, 'the end of the over');
    const expected = picks.map(bucket => pointsFor(bucket, bucketOf(end.overResult.runs)));
    const matches = ({ leaderboard }) => fans.every((user, index) => leaderboard.find(entry => entry.name === user.name)?.points === expected[index]);
    await browser.waitFor(event => event.type === 'leaderboard' && matches(event), 5000, 'the settled leaderboard');
    assert.ok(matches((await request(`${root}/leaderboard`)).data), 'The leaderboard API matches the live update');
    console.log(`Predictions: over ${target.over} locked on ball ${next.seq}, made ${end.overResult.runs}, picks ${picks.join(' and ')} earned ${expected.join(' and ')}`);
    return;
  }
  throw new Error('No predicted over was completed');
}

async function chat([sender], browser) {
  const sent = await Promise.all(Array.from({ length: 6 }, (_, index) => request(`${root}/chat`, {
    token: sender.token, body: { text: `What an over, great cricket! ${run} ${index + 1}` },
  })));
  assert.deepEqual(sent.map(({ status }) => status).sort(), [201, 201, 201, 201, 201, 429], 'The sixth attempt in ten seconds is limited');
  for (const { status, data } of sent) {
    if (status === 201) await browser.waitFor(event => event.type === 'chat' && event.message.id === data.message.id, 5000, 'a chat message');
  }
  console.log('Chat: five messages reached a second connection and the sixth attempt returned 429');
}

async function roles([user]) {
  assert.equal((await request(`${root}/simulate`, { body: {} })).status, 401);
  assert.equal((await request(`${root}/simulate`, { body: {}, token: user.token })).status, 403);
  const { ADMIN_EMAIL: email, ADMIN_PASSWORD: password } = process.env;
  if (!email || !password) return console.log('Roles: guest and fan rejected. Admin NOT checked, set ADMIN_EMAIL and ADMIN_PASSWORD');
  const admin = await request('/api/auth/login', { body: { email, password } });
  assert.equal(admin.status, 200, 'Admin login');
  assert.equal(admin.data.user.role, 'admin');
  const { status, data } = await request(`${root}/simulate`, { body: {}, token: admin.data.token });
  assert.equal(status, 200, 'Admin simulate');
  assert.equal((await request(`${root}/balls?since=${data.ball.seq - 1}`)).data.balls[0].seq, data.ball.seq);
  console.log(`Roles: guest and fan rejected, admin created ball ${data.ball.seq}`);
}

const { seq } = (await request('/api/matches')).data.matches[0];
const browser = listen(seq);
try {
  await browser.waitFor(event => event.type === 'ready', 10_000, 'the live feed');
  const fans = await Promise.all([fan('Asha'), fan('Ravi')]);
  const checks = await Promise.allSettled([predictions(fans, browser), chat(fans, browser), roles(fans)]);
  const balls = browser.events.filter(event => event.type === 'ball');
  const gap = Math.max(...balls.slice(1).map((ball, index) => ball.timestamp - balls[index].timestamp));
  console.log(`Cadence: longest gap ${gap} ms over ${balls.length} balls`);
  for (const { reason } of checks) if (reason) { console.error(reason.message); process.exitCode = 1; }
  assert.ok(gap <= 3000, 'A ball must arrive at least every three seconds');
} finally {
  browser.socket.terminate();
}
