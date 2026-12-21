const net = require('node:net');

const channel = 'krikbuzz:events';
function command(...parts) {
  return Buffer.concat([Buffer.from('*' + parts.length + '\r\n'), ...parts.flatMap(part => {
    const b = Buffer.from(String(part));
    return [Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n')];
  })]);
}
// Parse the RESP values used by Redis subscription messages.
function parse(buffer, offset = 0) {
  const end = buffer.indexOf('\r\n', offset);
  if (end < 0) return null;
  const kind = String.fromCharCode(buffer[offset]);
  const line = buffer.toString('utf8', offset + 1, end);
  let pos = end + 2;
  if (kind === '+' || kind === '-') return { value: line, pos };
  if (kind === ':') return { value: Number(line), pos };
  if (kind === '$') {
    const length = Number(line);
    if (length === -1) return { value: null, pos };
    if (buffer.length < pos + length + 2) return null;
    return { value: buffer.toString('utf8', pos, pos + length), pos: pos + length + 2 };
  }
  if (kind === '*') {
    const values = [];
    for (let i = 0; i < Number(line); i++) {
      const item = parse(buffer, pos);
      if (!item) return null;
      values.push(item.value); pos = item.pos;
    }
    return { value: values, pos };
  }
  throw Error('Unexpected Redis response');
}
function createBus(url, onMessage, onReady = () => {}) {
  const address = new URL(url);
  if (address.protocol !== 'redis:' || address.username || address.password || (address.pathname && address.pathname !== '/')) {
    throw Error('Use a redis://host:port URL for the local Redis service');
  }
  const options = { host: address.hostname, port: Number(address.port || 6379) };
  let publisher, subscriber, stopped = false;
  const timers = new Set();
  function retry(fn) {
    if (stopped) return;
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, 1000);
    timers.add(timer); timer.unref();
  }
  function connectPublisher() {
    publisher = net.createConnection(options);
    publisher.on('error', () => {});
    publisher.on('data', () => {});
    publisher.on('close', () => retry(connectPublisher));
  }
  function connectSubscriber() {
    subscriber = net.createConnection(options);
    let pending = Buffer.alloc(0);
    subscriber.on('connect', () => subscriber.write(command('SUBSCRIBE', channel)));
    subscriber.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      try {
        while (pending.length) {
          const item = parse(pending);
          if (!item) break;
          pending = pending.subarray(item.pos);
          const value = item.value;
          if (Array.isArray(value) && value[0] === 'subscribe') onReady();
          if (Array.isArray(value) && value[0] === 'message') {
            try { onMessage(JSON.parse(value[2])); } catch {}
          }
        }
      } catch { subscriber.destroy(); }
    });
    subscriber.on('error', () => {});
    subscriber.on('close', () => retry(connectSubscriber));
  }
  connectPublisher(); connectSubscriber();
  return {
    publish(value) {
      if (publisher && !publisher.connecting && !publisher.destroyed) publisher.write(command('PUBLISH', channel, JSON.stringify(value)));
    },
    close() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      publisher?.destroy(); subscriber?.destroy();
    }
  };
}
module.exports = { createBus, command, parse };
