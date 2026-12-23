import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { advance, initializeStore, matchState, readBall, basicCommentary } from '../src/store.js';
import { makeFanout } from '../src/fanout.js';

function edge() {
  const db = new DatabaseSync(':memory:');
  db.edge = true;
  db.transactionSync = run => run();
  return initializeStore(db);
}

test('legacy and compact edge rows replay together and restore state', () => {
  const db = edge();
  const balls = [];
  for (let i = 0; i < 72; i++) {
    db.compact = i >= 30;
    balls.push(advance(db, 'demo', () => ({ kind: 'runs', batRuns: 1, extras: 0 }), () => 'One run.'));
  }
  assert.deepEqual(db.prepare('SELECT * FROM balls ORDER BY seq').all().map(readBall), balls);
  assert.equal(matchState(db, 'demo').state.runs, 12);
  db.close();
});

test('a winning no-ball never promises a free hit, including older saved lines', () => {
  const ball = { kind: 'no-ball', bowler: 'Dev', batRuns: 4, score: { complete: true, battingTeam: 'BLR' } };
  assert.match(basicCommentary(ball), /complete the chase/);
  assert.doesNotMatch(readBall({ payload: JSON.stringify(ball), ai_line: 'Free hit next.' }).commentary, /free hit/i);
});

test('joined sockets see no pre-join broadcast and grouped sends stay ordered', async () => {
  const jobs = [];
  const socket = () => ({ readyState: 1, events: [], send(x) { this.events.push(x); } });
  const ready = new Set(Array.from({ length: 50 }, socket));
  const send = makeFanout(ready, job => jobs.push(job), async () => {});
  send('ball', true);
  const fresh = socket();
  ready.add(fresh);
  send('leaderboard', false);
  await Promise.all(jobs);
  for (const fan of ready) assert.deepEqual(fan.events, fan === fresh ? ['leaderboard'] : ['ball', 'leaderboard']);
});
