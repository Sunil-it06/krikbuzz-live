const test = require('node:test');
const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const { server, db, advance, current } = require('../server');

test('live API, replay, fan-out, predictions and chat', async t => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let cookie = '';
  const post = (route, data) => fetch(base + '/api/matches/demo/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(data)
  });
  const signup = async username => (await fetch(base + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'test-password' })
  })).headers.get('set-cookie').split(';')[0];
  t.after(() => { server.close(); db.close(); });
  assert.deepEqual(await (await fetch(base + '/api/health')).json(), { status: 'ok' });
  cookie = await signup('TestFan');
  const prediction = { innings: 1, over: 0, bucket: '0-5' };
  assert.equal((await post('predictions', prediction)).status, 201);
  assert.equal((await post('predictions', prediction)).status, 409);
  advance();
  const first = cookie;
  cookie = await signup('LateFan');
  assert.equal((await post('predictions', prediction)).status, 409);
  cookie = first;
  const clients = Array.from({ length: 50 }, () => new WebSocket(base.replace('http','ws') + '/ws?matchId=demo&since=1'));
  await Promise.all(clients.map(ws => new Promise((resolve,reject) => { ws.onopen = resolve; ws.onerror = reject; })));
  const received = clients.map(ws => new Promise(resolve => { ws.onmessage = e => resolve(JSON.parse(e.data)); }));
  const start = Date.now();
  advance();
  const balls = await Promise.all(received);
  assert.ok(Date.now() - start < 1000);
  assert.ok(balls.every(b => b.type === 'ball' && b.seq === 2));
  clients.forEach(ws => ws.close());
  const replay = new WebSocket(base.replace('http','ws') + '/ws?matchId=demo&since=0');
  const seqs = await new Promise(resolve => {
    const list = [];
    replay.onmessage = e => { list.push(JSON.parse(e.data).seq); if (list.length === 2) { replay.close(); resolve(list); } };
  });
  assert.deepEqual(seqs, [1,2]);
  while (current().legal < 6) advance();
  assert.equal(db.prepare('SELECT count(*) AS n FROM predictions WHERE points IS NOT NULL').get().n, 1);
  const answer = await (await post('ask', { question: 'What is the current run rate?' })).json();
  assert.match(answer.answer, /run rate/);
  const wicket = await (await post('ask', { question: 'wicket' })).json();
  assert.match(wicket.answer, /The score is/);
  const batting = await (await post('ask', { question: 'Who is batting?' })).json();
  assert.match(batting.answer, /at the crease/);
  const player = await (await post('ask', { question: 'How many runs has V. Kohli scored?' })).json();
  assert.match(player.answer, /V\. Kohli has \d+ runs from \d+ balls/);
  const sixes = await (await post('ask', { question: 'Who has hit the most sixes?' })).json();
  assert.match(sixes.answer, /lead|No sixes/);
  const unsupported = await (await post('ask', { question: 'Who is the top scorer in the IPL?' })).json();
  assert.match(unsupported.answer, /I can answer/);
  assert.equal((await post('chat', { text: 'Great shot' })).status, 201);
  assert.equal((await post('chat', { text: 'idiot' })).status, 422);
  while (current().innings === 1) advance();
  const summary = (await (await fetch(base + '/api/matches/demo/summary')).json()).summary;
  assert.equal(summary.innings, 1);
  assert.equal(summary.highlights.length, 3);
  assert.match(summary.highlights[0], /India finished/);
});
