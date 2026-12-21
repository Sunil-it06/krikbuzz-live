const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createBus, parse } = require('../redis-bus');

function resp(value) {
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('*' + value.length + '\r\n'), ...value.map(resp)]);
  if (typeof value === 'number') return Buffer.from(':' + value + '\r\n');
  const b = Buffer.from(String(value));
  return Buffer.concat([Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n')]);
}
test('Redis protocol bus carries events between subscribers', async t => {
  const subscribers = new Set();
  const fakeRedis = net.createServer(socket => {
    let pending = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        const item = parse(pending);
        if (!item) break;
        pending = pending.subarray(item.pos);
        const [verb, channel, message] = item.value;
        if (verb === 'SUBSCRIBE') { subscribers.add(socket); socket.write(resp(['subscribe', channel, 1])); }
        if (verb === 'PUBLISH') {
          for (const sub of subscribers) sub.write(resp(['message', channel, message]));
          socket.write(resp(subscribers.size));
        }
      }
    });
    socket.on('close', () => subscribers.delete(socket));
  });
  await new Promise(resolve => fakeRedis.listen(0, '127.0.0.1', resolve));
  const url = 'redis://127.0.0.1:' + fakeRedis.address().port;
  let ready = 0, resolveReady, resolveMessage;
  const bothReady = new Promise(resolve => { resolveReady = resolve; });
  const message = new Promise(resolve => { resolveMessage = resolve; });
  const onReady = () => { if (++ready === 2) resolveReady(); };
  const a = createBus(url, () => {}, onReady);
  const b = createBus(url, resolveMessage, onReady);
  t.after(() => { a.close(); b.close(); fakeRedis.close(); });
  await bothReady;
  a.publish({ type: 'ball', seq: 42 });
  assert.deepEqual(await message, { type: 'ball', seq: 42 });
});
