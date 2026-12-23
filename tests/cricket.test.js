import test from 'node:test';
import assert from 'node:assert/strict';
import { bucketOf, newInnings, outcome, playDelivery, pointsFor, upcoming } from '../src/cricket.js';

const dot = { kind: 'runs', batRuns: 0, extras: 0 };

test('extras add runs, lock the over, and leave legal overs unchanged', () => {
  const start = newInnings();
  const extra = playDelivery(start, { kind: 'no-ball', batRuns: 4, extras: 1 });
  assert.deepEqual(upcoming(start), { innings: 1, over: 1 });
  assert.deepEqual(upcoming(extra.state), { innings: 1, over: 2 });
  assert.equal(extra.ball.score.runs, 5);
  assert.equal(extra.ball.score.overs, '0.0');
  assert.equal(extra.ball.score.runRate, 0);
  assert.equal(extra.state.freeHit, true);
  assert.equal(outcome(extra.state, () => .08).kind, 'runs');
  let result = extra;
  for (let i = 0; i < 6; i++) result = playDelivery(result.state, dot);
  assert.equal(result.ball.score.overs, '1.0');
  assert.equal(result.ball.score.runRate, 5);
  assert.equal(result.settled.runs, 5);
  assert.equal(result.state.freeHit, false);
});

test('chase can finish on an illegal delivery and settles the shortened over', () => {
  const start = newInnings(2, 1);
  const result = playDelivery(start, { kind: 'wide', batRuns: 0, extras: 1 });
  assert.equal(result.state.complete, true);
  assert.equal(result.state.legal, 0);
  assert.deepEqual(result.settled, { innings: 2, over: 1, runs: 1 });
  assert.deepEqual(upcoming(result.state), { innings: 3, over: 1 });
});

test('strike rotates and an innings ends at ten wickets or thirty legal deliveries', () => {
  const start = newInnings();
  const single = playDelivery(start, { kind: 'runs', batRuns: 1, extras: 0 });
  assert.equal(single.state.striker, 1);
  assert.equal(single.state.nonStriker, 0);
  let state = start;
  for (let i = 0; i < 10; i++) state = playDelivery(state, { kind: 'wicket', batRuns: 0, extras: 0 }).state;
  assert.equal(state.wickets, 10);
  assert.equal(state.complete, true);
  state = start;
  for (let i = 0; i < 30; i++) state = playDelivery(state, dot).state;
  assert.equal(state.complete, true);
  assert.equal(state.legal, 30);
});

test('bucket boundaries and adjacency', () => {
  assert.deepEqual([0, 5, 6, 10, 11, 40].map(bucketOf), ['0-5', '0-5', '6-10', '6-10', '11+', '11+']);
  assert.equal(pointsFor('0-5', '0-5'), 10);
  assert.equal(pointsFor('6-10', '0-5'), 3);
  assert.equal(pointsFor('0-5', '6-10'), 3);
  assert.equal(pointsFor('11+', '0-5'), 0);
});
