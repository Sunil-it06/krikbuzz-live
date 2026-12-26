const test = require('node:test');
const assert = require('node:assert/strict');
process.env.DB_PATH = ':memory:';
const { server, db, auth } = require('../server');

test('accounts, sessions, roles and admin simulation', async t => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, data, cookie = '', headers = {}) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: JSON.stringify(data)
  });
  const me = async cookie => (await (await fetch(base + '/api/auth/me', { headers: { Cookie: cookie } })).json()).user;
  const session = res => res.headers.get('set-cookie').split(';')[0];
  const simulate = '/api/matches/demo/simulate';
  const balls = () => db.prepare('SELECT count(*) AS n FROM balls').get().n;

  // Signup ignores a requested role and stores no plain password or session token.
  const created = await post('/api/auth/signup', { username: 'Asha', password: 'long-password', role: 'admin' });
  assert.equal(created.status, 201);
  assert.match(created.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const fan = session(created);
  assert.deepEqual(await me(fan), { username: 'Asha', role: 'fan' });
  assert.notEqual(db.prepare('SELECT hash FROM users').get().hash, 'long-password');
  assert.ok(!fan.includes(db.prepare('SELECT token FROM sessions').get().token));
  assert.equal((await post('/api/auth/signup', { username: 'asha', password: 'long-password' })).status, 409);
  assert.equal((await post('/api/auth/signup', { username: 'a b', password: 'long-password' })).status, 422);
  assert.equal((await post('/api/auth/signup', { username: 'Ravi', password: 'short' })).status, 422);

  // Writes need a session, and the name comes from it, not the request body.
  assert.equal((await post('/api/matches/demo/chat', { fan: 'Someone', text: 'Hi' })).status, 401);
  assert.equal((await post('/api/matches/demo/predictions', { innings: 1, over: 0, bucket: '0-5' })).status, 401);
  assert.equal((await (await post('/api/matches/demo/chat', { fan: 'Someone', text: 'Hi' }, fan)).json()).fan, 'Asha');
  assert.equal((await post('/api/matches/demo/chat', { text: 'Hi' }, fan, { Origin: 'http://other.example' })).status, 403);
  assert.equal((await post('/api/matches/demo/chat', { text: 'Hi' }, fan, { 'Content-Type': 'text/plain' })).status, 415);

  // Simulation is admin only.
  assert.equal((await post(simulate, {})).status, 401);
  assert.equal((await post(simulate, { role: 'admin' }, fan)).status, 403);
  assert.equal(balls(), 0);
  await auth.ensureAdmin('Umpire', 'admin-password');
  const admin = session(await post('/api/auth/login', { username: 'umpire', password: 'admin-password' }));
  const one = await (await post(simulate, {}, admin)).json();
  assert.equal(one.balls.length, 1);
  const six = await (await post(simulate, { balls: 6 }, admin)).json();
  assert.deepEqual(six.balls.map(b => b.seq), [2, 3, 4, 5, 6, 7]);
  assert.equal(balls(), 7);
  for (const bad of [0, 37, 1.5, '2']) assert.equal((await post(simulate, { balls: bad }, admin)).status, 422);

  // Taking over an existing name replaces its password and ends its sessions.
  await auth.ensureAdmin('Asha', 'new-admin-password');
  assert.equal(await me(fan), null);
  assert.equal((await post('/api/auth/login', { username: 'Asha', password: 'long-password' })).status, 401);

  // Logout and expiry both end a session.
  assert.equal((await post('/api/auth/logout', {}, admin)).status, 200);
  assert.equal(await me(admin), null);
  const again = session(await post('/api/auth/login', { username: 'Umpire', password: 'admin-password' }));
  db.exec('UPDATE sessions SET expires=0');
  assert.equal(await me(again), null);

  // Repeated failures are throttled, including a later correct password.
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/auth/login', { username: 'Umpire', password: 'wrong-password' })).status, 401);
  assert.equal((await post('/api/auth/login', { username: 'Umpire', password: 'admin-password' })).status, 429);
});
