const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { initialState, deliver, bucket } = require('./cricket');

fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'data', 'live.sqlite'));
db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS balls (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS predictions (fan TEXT, innings INTEGER, over_no INTEGER, bucket TEXT, points INTEGER, PRIMARY KEY(fan, innings, over_no));
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY AUTOINCREMENT, fan TEXT, text TEXT, created TEXT);
`);
db.prepare('INSERT OR IGNORE INTO state VALUES (1, ?)').run(JSON.stringify(initialState()));
const clients = new Set();
function frame(value, opcode = 1) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(body.length < 126 ? 2 : body.length < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = body.length;
  else if (header.length === 4) { header[1] = 126; header.writeUInt16BE(body.length, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
  return Buffer.concat([header, body]);
}
function send(socket, value) { if (!socket.destroyed) socket.write(frame(value)); }
function broadcast(value) { for (const socket of clients) send(socket, value); }
function ballsSince(seq) {
  return db.prepare('SELECT seq, data FROM balls WHERE seq > ? ORDER BY seq').all(seq).map(r => ({ ...JSON.parse(r.data), type: 'ball', seq: r.seq }));
}
function current() { return JSON.parse(db.prepare('SELECT value FROM state WHERE id=1').get().value); }
function advance() {
  const { state, ball } = deliver(current());
  db.exec('BEGIN IMMEDIATE');
  let seq;
  try {
    seq = Number(db.prepare('INSERT INTO balls(data) VALUES (?)').run(JSON.stringify(ball)).lastInsertRowid);
    db.prepare('UPDATE state SET value=? WHERE id=1').run(JSON.stringify(state));
    if (ball.overTotal !== null) {
      const actual = bucket(ball.overTotal);
      const rank = ['0-5', '6-10', '11+'];
      const rows = db.prepare('SELECT fan, bucket FROM predictions WHERE innings=? AND over_no=? AND points IS NULL').all(ball.innings, ball.over);
      const update = db.prepare('UPDATE predictions SET points=? WHERE fan=? AND innings=? AND over_no=?');
      for (const row of rows) update.run(row.bucket === actual ? 10 : Math.abs(rank.indexOf(row.bucket) - rank.indexOf(actual)) === 1 ? 3 : 0, row.fan, ball.innings, ball.over);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  broadcast({ ...ball, type: 'ball', seq });
  enrichCommentary(seq, ball).catch(() => {});
}
// Optional OpenAI-compatible provider. Only delivery facts are sent.
async function model(messages) {
  if (!process.env.LLM_URL || !process.env.LLM_KEY || !process.env.LLM_MODEL) return null;
  const response = await fetch(process.env.LLM_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.LLM_KEY },
    body: JSON.stringify({ model: process.env.LLM_MODEL, messages, max_tokens: 70, temperature: 0 }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) return null;
  return (await response.json()).choices?.[0]?.message?.content?.trim() || null;
}
async function enrichCommentary(seq, ball) {
  const phrases = ball.wicket ? ['Big moment'] : ball.wide ? ['Extra run'] : ball.runs >= 4 ? ['Clean strike', 'Well played'] : ball.runs === 0 ? ['Tight bowling'] : ['Well played'];
  const choice = await model([
    { role: 'system', content: 'Choose one phrase for this delivery from: ' + phrases.join(', ') + '. Reply with the phrase only.' },
    { role: 'user', content: JSON.stringify({ runs: ball.runs, wicket: ball.wicket, wide: ball.wide }) }
  ]);
  if (!phrases.includes(choice)) return;
  const commentary = choice + ' — ' + ball.commentary;
  db.prepare('UPDATE balls SET data=json_set(data, \'$.commentary\', ?) WHERE seq=?').run(commentary, seq);
  broadcast({ type: 'commentary', seq, commentary });
}
function json(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); }
async function body(req) {
  let value = '';
  for await (const chunk of req) { value += chunk; if (value.length > 10000) throw Error('Request too large'); }
  return JSON.parse(value || '{}');
}
function answer(question) {
  const s = current();
  const q = String(question).toLowerCase().trim().replace(/[?!.]+$/, '').replace(/\s+/g, ' ');
  const scope = '(?: (?:right now|currently|in this innings|in the current innings|in this match|in the match))?';
  const matches = pattern => new RegExp('^(?:' + pattern + ')' + scope + '$').test(q);
  if (matches('who (?:is|was) (?:the )?(?:top|highest|leading) scor(?:er|ing batter)|who (?:has|has scored) (?:the )?most runs|(?:the )?top scorer')) {
    const top = [...s.batting].sort((a,b) => b.runs-a.runs)[0];
    return s.legal ? `${top.name} leads the innings with ${top.runs} runs from ${top.balls} balls.` : 'There is no batting data yet.';
  }
  if (matches('(?:what is |what s |whats )?(?:the )?(?:current )?(?:run rate|rate per over|rr)')) return s.legal ? `The current run rate is ${(s.runs*6/s.legal).toFixed(2)} runs per over.` : 'Run rate is unavailable before the first legal ball.';
  if (matches('(?:what is |what s |whats |how many )?(?:the )?(?:current )?(?:score|wickets|overs|runs|total)(?: (?:are there|have been scored|have fallen))?')) return `The score is ${s.runs}/${s.wickets} after ${Math.floor(s.legal/6)}.${s.legal%6} overs.`;
  return 'I can answer questions about the current score, wickets, overs, run rate and top scorer using the stored match data.';
}
async function askMatch(question) {
  // The model may classify a supported question. All numbers come from the scorecard.
  const fallback = answer(question);
  if (!process.env.LLM_URL || !process.env.LLM_KEY || !process.env.LLM_MODEL) return fallback;
  const intent = await model([
    { role: 'system', content: 'Classify the question as TOP, RATE, SCORE or UNSUPPORTED. TOP means current top scorer. RATE means current run rate. SCORE means current team score, wickets or overs. Reply with one label only.' },
    { role: 'user', content: String(question).slice(0,300) }
  ]).catch(() => null);
  if (intent === 'UNSUPPORTED') return 'I can answer questions about the current score, wickets, overs, run rate and top scorer using the stored match data.';
  // Require the local parser to recognize the question too.
  if (!['TOP','RATE','SCORE'].includes(intent)) return fallback;
  return fallback;
}
const chatTimes = new Map();
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/health') return json(res, 200, { status: 'ok' });
    if (req.method === 'GET' && p === '/api/matches') return json(res, 200, [{ id: 'demo', name: 'India vs New Zealand', format: 'T20', venue: 'Wankhede Stadium, Mumbai', status: 'live', state: current() }]);
    if (req.method === 'GET' && p === '/api/matches/demo') {
      const recent = db.prepare('SELECT seq, data FROM balls ORDER BY seq DESC LIMIT 80').all().reverse().map(r => ({ ...JSON.parse(r.data), type: 'ball', seq: r.seq }));
      return json(res, 200, { id: 'demo', state: current(), balls: recent });
    }
    const match = p.match(/^\/api\/matches\/([^/]+)\/(balls|predictions|leaderboard|chat|ask|simulate)$/);
    if (match) {
      if (match[1] !== 'demo') return json(res, 404, { error: 'Match not found' });
      const action = match[2];
      if (req.method === 'GET' && action === 'balls') return json(res, 200, { balls: ballsSince(Math.max(0, Number(url.searchParams.get('since')) || 0)) });
      if (req.method === 'GET' && action === 'leaderboard') return json(res, 200, { leaderboard: db.prepare('SELECT fan, SUM(points) AS points FROM predictions WHERE points IS NOT NULL GROUP BY fan ORDER BY points DESC, fan LIMIT 20').all() });
      if (req.method === 'GET' && action === 'chat') return json(res, 200, { messages: db.prepare('SELECT * FROM chat ORDER BY id DESC LIMIT 50').all().reverse() });
      if (req.method === 'POST' && action === 'ask') { const b = await body(req); return json(res, 200, { answer: await askMatch(b.question || '') }); }
      if (req.method === 'POST' && action === 'predictions') {
        const b = await body(req), s = current();
        if (!b.fan || !Number.isInteger(b.innings) || !Number.isInteger(b.over) || !['0-5','6-10','11+'].includes(b.bucket)) return json(res, 400, { error: 'Invalid prediction' });
        const next = Math.floor(s.legal / 6) + (s.overStarted ? 1 : 0);
        if (b.innings !== s.innings || b.over !== next || next >= 20) return json(res, 409, { error: 'Prediction window closed' });
        try { db.prepare('INSERT INTO predictions VALUES (?, ?, ?, ?, NULL)').run(String(b.fan).slice(0,60), b.innings, b.over, b.bucket); }
        catch { return json(res, 409, { error: 'Already predicted' }); }
        return json(res, 201, { ok: true });
      }
      if (req.method === 'POST' && action === 'chat') {
        const b = await body(req), fan = String(b.fan || 'Fan').slice(0,40), text = String(b.text || '').trim();
        if (!text || text.length > 300) return json(res, 422, { error: 'Enter 1–300 characters' });
        const now = Date.now();
        const recent = (chatTimes.get(fan) || []).filter(t => now - t < 10000);
        if (recent.length >= 5) return json(res, 429, { error: 'Please wait before sending another message' });
        recent.push(now); chatTimes.set(fan, recent);
        const verdict = await model([{ role: 'system', content: 'Classify this chat message as ALLOW or BLOCK for abusive harassment or hate. Reply only ALLOW or BLOCK.' }, { role: 'user', content: text }]).catch(() => null);
        if (verdict === 'BLOCK' || /\b(fuck|shit|bitch|idiot|stupid)\b/i.test(text)) return json(res, 422, { error: 'Message blocked by moderation' });
        const created = new Date().toISOString();
        const id = Number(db.prepare('INSERT INTO chat(fan,text,created) VALUES (?,?,?)').run(fan, text, created).lastInsertRowid);
        const message = { id, fan, text, created };
        broadcast({ type: 'chat', message });
        return json(res, 201, message);
      }
      if (action === 'simulate') return json(res, 403, { error: 'Simulation runs automatically' });
    }
    const files = { '/': ['index.html','text/html'], '/app.js': ['app.js','text/javascript'], '/style.css': ['style.css','text/css'], '/sw.js': ['sw.js','text/javascript'], '/manifest.json': ['manifest.json','application/manifest+json'], '/icon.svg': ['icon.svg','image/svg+xml'] };
    if (req.method === 'GET' && files[p]) {
      const [file, mime] = files[p];
      res.writeHead(200, { 'Content-Type': mime }); return fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
    }
    json(res, 404, { error: 'Not found' });
  } catch { if (!res.headersSent) json(res, 400, { error: 'Invalid request' }); }
});
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== 'demo' || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  // Replay and subscription share one event-loop turn so no ball can interleave.
  for (const ball of ballsSince(Math.max(0, Number(url.searchParams.get('since')) || 0))) send(socket, ball);
  clients.add(socket);
  socket.on('data', data => { if ((data[0] & 15) === 8) socket.end(Buffer.from([0x88, 0])); });
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
});
if (require.main === module) {
  if (!db.prepare('SELECT seq FROM balls LIMIT 1').get()) {
    for (let i = 0; i < 24; i++) advance();
  }
  setInterval(() => { try { advance(); } catch (error) { console.error(error.message); } }, 2500);
  server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Krikbuzz Live listening on ' + (process.env.PORT || 3000)));
}
module.exports = { server, db, advance, ballsSince, current, answer };
