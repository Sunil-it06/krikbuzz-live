const assert = require('node:assert/strict');
const ports = [process.env.CENTRE_A_PORT || 3000, process.env.CENTRE_B_PORT || 3001];
const sockets = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw Error('Timed out waiting for deliveries');
    await pause(50);
  }
}
async function connect(port, since) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`);
  sockets.push(ws);
  const balls = [];
  ws.onmessage = event => {
    const data = JSON.parse(event.data);
    if (data.type === 'ball') balls.push({ seq: data.seq, received: Date.now() });
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(Error('WebSocket connection failed'));
  });
  return balls;
}
async function run() {
  for (const port of ports) {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json());
    assert.equal(health.status, 'ok');
  }
  const snapshot = await fetch(`http://127.0.0.1:${ports[0]}/api/matches/demo`).then(r => r.json());
  const since = snapshot.balls.at(-1)?.seq || 0;
  const [a, b] = await Promise.all(ports.map(port => connect(port, since)));
  const latest = await fetch(`http://127.0.0.1:${ports[0]}/api/matches/demo`).then(r => r.json());
  const baseline = latest.balls.at(-1)?.seq || since;
  const fresh = list => list.filter(ball => ball.seq > baseline);
  await until(() => fresh(a).length >= 2 && fresh(b).length >= 2);
  const first = fresh(a).slice(0,2), second = fresh(b).slice(0,2);
  assert.deepEqual(first.map(x => x.seq), second.map(x => x.seq));
  const maxSkew = Math.max(...first.map((x,i) => Math.abs(x.received - second[i].received)));
  assert.ok(maxSkew < 1000, 'Cross-hub delivery skew exceeded one second');
  const replay = await connect(ports[1], baseline);
  await until(() => replay.length >= 2);
  assert.deepEqual(replay.slice(0,2).map(x => x.seq), first.map(x => x.seq));
  console.log(JSON.stringify({ result: 'passed', sequences: first.map(x => x.seq), maxCrossHubSkewMs: maxSkew, replay: 'ordered' }));
}
run().catch(error => { console.error(error.message); process.exitCode = 1; })
  .finally(() => sockets.forEach(ws => ws.close()));
