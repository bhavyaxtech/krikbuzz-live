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

import { buildBlock, replayPage, sendPage } from '../src/replay.js';
import { enrichCommentary } from '../src/ai.js';

test('replay blocks match original rows at all boundaries, with missing blocks and a live tail', async () => {
  const db = edge();
  db.compact = true;
  const balls = Array.from({length: 800}, () => advance(db,'demo',()=>({kind:'runs',batRuns:1,extras:0}),()=> 'One run.'));
  const check = () => {
    for (const since of [0,1,255,256,257,511,512,800]) {
      let cursor = since;
      const result = [];
      while (cursor < 800) {
        const page = replayPage(db,'demo',cursor,800);
        assert.ok(page.length);
        result.push(...page.map(([,text])=>JSON.parse(text)));
        cursor = page.at(-1)[0];
      }
      assert.deepEqual(result,balls.slice(since));
    }
  };
  check();
  assert.equal(buildBlock(db,'demo',511),false);
  assert.equal(buildBlock(db,'demo',800),true);
  check();
  assert.equal(buildBlock(db,'demo',800),true);
  assert.equal(buildBlock(db,'demo',800),false);
  check();
  let cursor=510;
  const got=[];
  const socket={readyState:1,send(text){got.push(JSON.parse(text).seq);if(got.length===1)advance(db,'demo');}};
  while(cursor<matchState(db,'demo').seq) cursor=await sendPage(socket,replayPage(db,'demo',cursor,matchState(db,'demo').seq),cursor);
  assert.deepEqual(got,Array.from({length:291},(_,i)=>511+i));
  const blocks=db.prepare('SELECT COUNT(*) AS n FROM replay_blocks').get().n;
  console.log('Replay rows before',800,'after',blocks + 800-blocks*256);
  await enrichCommentary(db,'demo',async()=>({choices:[1]}),'scope');
  assert.equal(db.commentaryThrough,801);
  db.close();
});
