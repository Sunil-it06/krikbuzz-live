const test = require('node:test');
const assert = require('node:assert/strict');
const { initialState, deliver, bucket } = require('../cricket');

test('wides add runs without advancing legal balls', () => {
  const { state, ball } = deliver(initialState(), () => 0.01);
  assert.equal(state.runs, 1);
  assert.equal(state.legal, 0);
  assert.equal(state.overStarted, true);
  assert.equal(ball.wide, true);
  assert.equal(ball.score.overs, '0.0');
});
test('six legal balls complete an over and retain a score snapshot', () => {
  let state = initialState(), ball;
  for (let i = 0; i < 6; i++) ({ state, ball } = deliver(state, () => 0.7));
  assert.equal(state.legal, 6);
  assert.equal(state.runs, 24);
  assert.equal(ball.overTotal, 24);
  assert.equal(ball.score.overs, '1.0');
  assert.equal(state.overStarted, false);
  assert.equal(bucket(ball.overTotal), '11+');
});
test('wickets and innings rollover', () => {
  let state = initialState();
  for (let i = 0; i < 10; i++) ({ state } = deliver(state, () => 0.08));
  assert.equal(state.wickets, 10);
  const next = deliver(state, () => 0.4);
  assert.equal(next.state.innings, 2);
  assert.equal(next.state.wickets, 0);
  assert.equal(next.state.legal, 1);
});
