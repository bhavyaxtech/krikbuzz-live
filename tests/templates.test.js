import test from 'node:test';
import assert from 'node:assert/strict';
import { commentaryLibrary, validTemplate, templateRequest } from '../src/templates.js';
import { openStore } from '../src/sqlite.js';
import { advance, readBall } from '../src/store.js';

const samples = ['{batter} collects a single.', 'One run for {batter} off {bowler}.', '{batter} adds one run.', '{bowler} concedes one to {batter}.', '{batter} gets a single against {bowler}.'];
test('templates reject unsupported facts, names, digits, bad slots and duplicates', () => {
  for (const s of samples) assert.ok(validTemplate('runs:1',s));
  for (const s of ['{batter} takes 1.', '{batter} takes two.', 'Arjun takes one.', 'Mumbai takes one.', 'One at Wankhede.', '{fielder} takes one.', 'A single.', 'x'.repeat(121), '{batter} hits one to cover.', '{batter} is caught.', '{batter} takes one in the rain.', samples[0]]) {
    assert.equal(validTemplate('runs:1',s,samples),false,s);
  }
  assert.equal(validTemplate('wicket:0','{batter} is out LBW.'),false);
  assert.equal(validTemplate('no-ball:0','A no-ball from {bowler}.'),true);
  console.log('Request bytes',Buffer.byteLength(JSON.stringify(templateRequest('runs:1',[]))));
});
test('template refresh persists its budget across restarts and replays exact text', async () => {
  const db = openStore(':memory:');
  let calls=0, now=1;
  const model = async () => { calls++; return {lines:samples}; };
  const lib = commentaryLibrary(db,model,()=>now);
  await lib.refresh();
  const restarted = commentaryLibrary(db,model,()=>now);
  await restarted.refresh();
  assert.equal(calls,1);
  const lines = new Set();
  for(let i=0;i<4;i++) {
    const ball = advance(db,'demo',()=>({kind:'runs',batRuns:1,extras:0}),restarted.line);
    assert.ok(ball.commentary.includes(ball.batter));
    assert.ok(!ball.commentary.includes('{'));
    lines.add(ball.commentary);
    assert.equal(readBall(db.prepare('SELECT * FROM balls WHERE seq=?').get(ball.seq)).commentary,ball.commentary);
  }
  assert.equal(lines.size,4);
  now+=1200000;
  const failed = commentaryLibrary(db,async()=>{throw Error('model offline');},()=>now);
  await assert.rejects(failed.refresh(),/model offline/);
  await commentaryLibrary(db,model,()=>now).refresh();
  assert.equal(calls,1);
  db.close();
});
