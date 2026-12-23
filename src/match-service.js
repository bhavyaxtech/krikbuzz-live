import { commentaryLibrary } from './templates.js';
import { replayPage } from './replay.js';
import { createServer } from 'node:http';
import express from 'express';
import helmet from 'helmet';
import { askMatch, enrichCommentary, moderationDecision, savedCommentary, summarizeInnings } from './ai.js';
import { authenticate, checkPassword, cleanEmail, hashPassword, revoke, seedUser, startSession, validEmail, validPassword } from './auth.js';
import { buckets, oversPerInnings } from './cricket.js';
import { parseCursor } from './cursor.js';
import { advance, decodePayload, describeMatch, leaderboard, matchState, readBall, reserveChatAttempt, savePrediction } from './store.js';

const clean = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';
const reply = (res, status, error) => res.status(status).json({ error });
const demoId = 'demo';

export async function createMatchServer({
  interval = 2800, generate = null, choose,
  seedDeliveries = 12, seedDemoFan = false, admin, trustProxy = false, aiChoiceScope,
  database, hubFactory, backgroundTask, staticRoot,
} = {}) {
  const db = database;
  if (admin) await seedUser(db, { ...admin, email: cleanEmail(admin.email), name: 'Match Admin', role: 'admin' });
  if (seedDemoFan) {
    await seedUser(db, { email: 'fan@example.com', password: 'DemoFan2026!', name: 'Demo Fan', role: 'fan' });
  }
  if (!matchState(db, demoId).seq) {
    for (let i = 0; i < seedDeliveries; i++) advance(db, demoId, choose);
  }
  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);
  app.use(helmet({
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null, connectSrc: ["'self'"], imgSrc: ["'self'", 'data:'] } },
    strictTransportSecurity: process.env.NODE_ENV === 'production' ? undefined : false,
  }));
  app.use('/api', (_, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Server-Time': String(Date.now()) }); next(); });
  app.use(express.json({ limit: '12kb' }));
  const server = createServer(app);
  const hub = hubFactory(server, db);
  const pending = new Set();
  const limits = new Map();
  const fallback = savedCommentary(db, generate && aiChoiceScope);
  const library = commentaryLibrary(db, generate);
  const commentate = ball => {
    const text = library.line(ball);
    if (text) {
      ball.commentarySource = 'ai-template';
      return text;
    }
    const prior = fallback(ball);
    ball.commentarySource = prior ? 'ai-choice' : 'rules';
    return prior;
  };
  let closing = false;
  let commentaryRunning = false;
  let retryAt = 0;

  function job(work) {
    const promise = work().catch(error => console.warn('Background AI:', error.message)).finally(() => pending.delete(promise));
    pending.add(promise);
    backgroundTask?.(promise);
    return promise;
  }

  function tick() {
    const ball = advance(db, demoId, choose, commentate);
    hub.broadcast(demoId, ball);
    if (ball.overResult) hub.broadcast(demoId, { type: 'leaderboard', leaderboard: leaderboard(db, demoId) });
    if (ball.score.complete && generate) {
      job(async () => hub.broadcast(demoId, await summarizeInnings(db, demoId, ball, generate, aiChoiceScope)));
    }
    return ball;
  }

  function limit(req, key, max, duration) {
    const now = Date.now();
    const remote = db.edge ? req.get('cf-connecting-ip') ?? req.ip : req.ip;
    const id = `${key}:${remote}`;
    const entry = limits.get(id);
    if (!entry || entry.until <= now) {
      if (limits.size >= 20_000) return false;
      limits.set(id, { until: now + duration, count: 1 });
      return true;
    }
    return ++entry.count <= max;
  }

  function requireUser(req, res, next) {
    req.user = authenticate(db, req.get('authorization'));
    if (!req.user) return reply(res, 401, 'Sign in to continue.');
    next();
  }

  app.get('/api/health', (_, res) => res.json({ status: 'ok' }));
  app.post('/api/auth/signup', async (req, res) => {
    if (!limit(req, 'signup', 20, 60_000)) return reply(res, 429, 'Too many sign-up attempts. Try again shortly.');
    const email = cleanEmail(req.body?.email);
    const name = clean(req.body?.name, 50);
    const password = req.body?.password;
    if (!name || !validEmail(email) || !validPassword(password)) {
      return reply(res, 400, 'Enter a name, a valid email and a password of 8–128 characters.');
    }
    const stored = await hashPassword(password);
    const user = db.prepare(`
      INSERT INTO users (email, name, password, role) VALUES (?, ?, ?, 'fan')
      ON CONFLICT DO NOTHING RETURNING id, email, name, role
    `).get(email, name, stored);
    if (!user) return reply(res, 409, 'An account already exists for this email.');
    res.status(201).json(startSession(db, user));
  });
  app.post('/api/auth/login', async (req, res) => {
    if (!limit(req, 'login', 30, 60_000)) return reply(res, 429, 'Too many sign-in attempts. Try again shortly.');
    const email = cleanEmail(req.body?.email);
    const password = req.body?.password;
    if (!validEmail(email) || !validPassword(password)) return reply(res, 401, 'Email or password is incorrect.');
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!await checkPassword(password, user?.password)) return reply(res, 401, 'Email or password is incorrect.');
    res.json(startSession(db, user));
  });
  app.get('/api/auth/me', requireUser, (req, res) => res.json({ user: req.user }));
  app.post('/api/auth/logout', requireUser, (req, res) => {
    revoke(db, req.get('authorization'));
    res.sendStatus(204);
  });

  app.get('/api/matches', (_, res) => res.json({ matches: [describeMatch(demoId, matchState(db, demoId))] }));
  app.param('id', (req, res, next, id) => {
    if (id !== demoId) return reply(res, 404, 'Match not found.');
    next();
  });
  const route = '/api/matches/:id';
  app.get(`${route}/balls`, async (req, res) => {
    const id = req.params.id;
    const since = parseCursor(req.query.since);
    if (since === null) return reply(res, 400, 'since must be a non-negative integer.');
    const { seq } = matchState(db, id);
    res.type('json').write('{"balls":[');
    let cursor = since;
    while (cursor < seq && !res.destroyed && !closing) {
      const rows = replayPage(db, id, cursor, seq);
      if (!rows.length) break;
      const chunk = (cursor === since ? '' : ',') + rows.map(([,line]) => line).join(',');
      cursor = rows.at(-1)[0];
      if (!res.write(chunk)) {
        await new Promise(resolve => {
          const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
          res.once('drain', done);
          res.once('close', done);
        });
      } else {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    if (!res.destroyed) res.end(']}');
  });
  app.get(`${route}/snapshot`, (req, res) => {
    const id = req.params.id;
    const current = matchState(db, id);
    const match = describeMatch(id, current);
    const balls = db.prepare('SELECT payload, ai_line FROM balls WHERE match_id = ? ORDER BY seq DESC LIMIT 48').all(id).reverse().map(readBall);
    const summary = db.prepare('SELECT innings, highlights FROM innings_summaries WHERE match_id = ? ORDER BY innings DESC LIMIT 1').get(id);
    const previous = current.state.previousInningsEnd !== undefined
      ? db.prepare('SELECT payload FROM balls WHERE match_id = ? AND seq = ?').get(id, current.state.previousInningsEnd)
      : db.prepare('SELECT payload FROM balls WHERE match_id = ? AND innings = ? ORDER BY seq DESC LIMIT 1').get(id, match.score.innings - 1);
    res.json({ match, balls, previousScore: previous ? decodePayload(previous.payload).score : null, summary: summary ? { ...summary, highlights: JSON.parse(summary.highlights) } : null });
  });

  app.get(`${route}/predictions`, requireUser, (req, res) => {
    const predictions = db.prepare(`
      SELECT innings, over, bucket, points, void FROM predictions
      WHERE match_id = ? AND user_id = ? ORDER BY innings DESC, over DESC LIMIT 10
    `).all(req.params.id, req.user.id);
    res.json({ predictions });
  });
  app.post(`${route}/predictions`, requireUser, (req, res) => {
    const { innings, over, bucket } = req.body ?? {};
    if (!Number.isSafeInteger(innings) || innings < 1 || !Number.isInteger(over) || over < 1 ||
        over > oversPerInnings || !buckets.includes(bucket)) return reply(res, 400, 'Invalid innings, over or runs bucket.');
    const result = savePrediction(db, req.params.id, req.user.id, { innings, over, bucket });
    if (result === 'locked') return reply(res, 409, 'That over is locked. Choose a bucket for the open over.');
    if (result === 'duplicate') return reply(res, 409, 'You already predicted this over.');
    res.status(201).json({ prediction: { innings, over, bucket } });
  });
  app.get(`${route}/leaderboard`, (req, res) => res.json({ leaderboard: leaderboard(db, req.params.id) }));

  app.get(`${route}/chat`, (req, res) => {
    const messages = db.prepare(`
      SELECT c.id, c.text, c.created_at AS timestamp, u.name
      FROM chat c JOIN users u ON u.id = c.user_id
      WHERE c.match_id = ? ORDER BY c.id DESC LIMIT 50
    `).all(req.params.id).reverse();
    res.json({ messages });
  });
  async function checkChat(req, res, next) {
    const text = clean(req.body?.text, 280);
    if (!text) return reply(res, 400, 'Enter a message of 1–280 characters.');
    if (!reserveChatAttempt(db, req.user.id)) {
      res.set('Retry-After', '10');
      return reply(res, 429, 'You can send 5 messages every 10 seconds.');
    }
    try {
      res.locals.decision = await moderationDecision(text, generate);
    } catch {
      return reply(res, 503, 'Moderation is temporarily unavailable. Please retry.');
    }
    res.locals.text = text;
    next();
  }
  app.post(`${route}/chat/preview`, requireUser, (req, res, next) => {
    if (req.user.role !== 'admin') return reply(res, 403, 'Admin access required.');
    next();
  }, checkChat, (_, res) => {
    const decision = res.locals.decision;
    res.status(decision.allowed ? 200 : 422).json(decision);
  });
  app.post(`${route}/chat`, requireUser, checkChat, (req, res) => {
    if (!res.locals.decision.allowed) return reply(res, 422, 'That message was blocked by chat moderation.');
    const { text } = res.locals;
    const id = req.params.id;
    const timestamp = Date.now();
    const row = db.prepare('INSERT INTO chat (match_id, user_id, text, created_at) VALUES (?, ?, ?, ?) RETURNING id')
      .get(id, req.user.id, text, timestamp);
    const message = { id: row.id, text, timestamp, name: req.user.name };
    hub.broadcast(id, { type: 'chat', message });
    res.status(201).json({ message });
  });
  app.post(`${route}/ask`, async (req, res) => {
    const question = clean(req.body?.question, 350);
    if (!question) return reply(res, 400, 'Enter a question of 1–350 characters.');
    if (!limit(req, 'ask', 40, 60_000)) return reply(res, 429, 'Too many questions. Try again shortly.');
    res.json({ answer: await askMatch(db, req.params.id, question, generate) });
  });
  app.post(`${route}/simulate`, requireUser, (req, res) => {
    if (req.user.role !== 'admin') return reply(res, 403, 'Admin access required.');
    res.json({ ball: tick() });
  });
  app.use('/api', (_, res) => reply(res, 404, 'Endpoint not found.'));
  if (staticRoot) app.use(express.static(staticRoot, { maxAge: 0 }));
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.too.large') return reply(res, 413, 'Request too large.');
    if (error.type === 'entity.parse.failed') return reply(res, 400, 'Invalid JSON body.');
    console.error(error);
    reply(res, 500, 'Something went wrong.');
  });

  function cleanSessions() {
    const now = Date.now();
    for (const [key, value] of limits) if (value.until <= now) limits.delete(key);
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now);
  }

  function updateCommentary() {
    if (!generate || commentaryRunning || Date.now() < retryAt) return;
    commentaryRunning = true;
    return job(async () => {
      try {
        await library.refresh();
        if (aiChoiceScope) {
          for (const event of await enrichCommentary(db, demoId, null, aiChoiceScope)) hub.broadcast(demoId, event);
        }
      } catch (error) {
        retryAt = Date.now() + 30_000;
        throw error;
      } finally {
        commentaryRunning = false;
      }
    });
  }

  const timers = [];
  if (!db.edge) {
    timers.push(setInterval(cleanSessions, 60_000).unref());
    if (interval > 0) timers.push(setInterval(tick, Math.min(3000, interval)).unref());
    if (generate) timers.push(setInterval(updateCommentary, 6000).unref());
  }

  return {
    db, server, tick, cleanSessions, updateCommentary,
    async close() {
      closing = true;
      timers.forEach(clearInterval);
      hub.close();
      await new Promise(resolve => server.close(resolve));
      await Promise.allSettled([...pending]);
      db.close();
    },
  };
}
