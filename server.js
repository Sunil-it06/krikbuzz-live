const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { initialState, deliver, bucket } = require('./cricket');
const { inningsHighlights } = require('./summaries');
const { createBus } = require('./redis-bus');
const { createAuth } = require('./auth');

const databasePath = process.env.DB_PATH || path.join(__dirname, 'data', 'live.sqlite');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new DatabaseSync(databasePath);
db.exec('PRAGMA busy_timeout=10000');
const schema = `
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS balls (seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS predictions (fan TEXT, innings INTEGER, over_no INTEGER, bucket TEXT, points INTEGER, PRIMARY KEY(fan, innings, over_no));
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY AUTOINCREMENT, fan TEXT, text TEXT, created TEXT);
  CREATE TABLE IF NOT EXISTS summaries (innings INTEGER PRIMARY KEY, highlights TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, salt TEXT NOT NULL, hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('fan', 'admin')), created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
`;
// Both Compose hubs may initialize the shared database at the same time.
for (let attempt = 0; ; attempt++) {
  try { db.exec(schema); break; }
  catch (error) {
    if (error.errcode !== 5 || attempt >= 10) throw error;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}
db.prepare('INSERT OR IGNORE INTO state VALUES (1, ?)').run(JSON.stringify(initialState()));
const auth = createAuth(db);
const clients = new Map();
const instance = randomUUID();
let bus;
const aiStatus = { lastSuccess: null, lastError: null };
const commentaryCache = new Map();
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
function sendBall(socket, ball) {
  if (ball.seq <= clients.get(socket)) return;
  send(socket, ball);
  if (clients.has(socket)) clients.set(socket, ball.seq);
}
function localBroadcast(value) {
  for (const socket of clients.keys()) {
    if (value.type === 'ball') {
      const last = clients.get(socket);
      if (value.seq > last + 1) {
        for (const ball of ballsSince(last)) if (ball.seq <= value.seq) sendBall(socket, ball);
      } else sendBall(socket, value);
    }
    else send(socket, value);
  }
}
function broadcast(value) {
  localBroadcast(value);
  bus?.publish({ instance, value });
}
if (process.env.REDIS_URL) {
  bus = createBus(process.env.REDIS_URL, event => {
    if (event.instance !== instance) localBroadcast(event.value);
  }, () => {
    // Recover deliveries persisted while the subscription was disconnected.
    for (const [socket, seq] of clients) for (const ball of ballsSince(seq)) sendBall(socket, ball);
  });
}
function ballsSince(seq) {
  return db.prepare('SELECT seq, data FROM balls WHERE seq > ? ORDER BY seq').all(seq).map(r => ({ ...JSON.parse(r.data), type: 'ball', seq: r.seq }));
}
function current() { return JSON.parse(db.prepare('SELECT value FROM state WHERE id=1').get().value); }
function advance() {
  // Read the state inside the write lock: an admin on another instance may be simulating too.
  db.exec('BEGIN IMMEDIATE');
  let state, ball, seq, highlights;
  try {
    ({ state, ball } = deliver(current()));
    seq = Number(db.prepare('INSERT INTO balls(data) VALUES (?)').run(JSON.stringify(ball)).lastInsertRowid);
    db.prepare('UPDATE state SET value=? WHERE id=1').run(JSON.stringify(state));
    if (ball.overTotal !== null) {
      const actual = bucket(ball.overTotal);
      const rank = ['0-5', '6-10', '11+'];
      const rows = db.prepare('SELECT fan, bucket FROM predictions WHERE innings=? AND over_no=? AND points IS NULL').all(ball.innings, ball.over);
      const update = db.prepare('UPDATE predictions SET points=? WHERE fan=? AND innings=? AND over_no=?');
      for (const row of rows) update.run(row.bucket === actual ? 10 : Math.abs(rank.indexOf(row.bucket) - rank.indexOf(actual)) === 1 ? 3 : 0, row.fan, ball.innings, ball.over);
    }
    if (ball.inningsEnd) {
      highlights = inningsHighlights(db, ball).slice(0, 3);
      db.prepare('INSERT OR REPLACE INTO summaries VALUES (?, ?)').run(ball.innings, JSON.stringify(highlights));
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  broadcast({ ...ball, type: 'ball', seq });
  if (highlights) {
    broadcast({ type: 'summary', innings: ball.innings, highlights });
    enrichSummary(ball).catch(() => {});
  }
  enrichCommentary(seq, ball).catch(() => {});
  return { ...ball, type: 'ball', seq };
}
async function enrichSummary(ball) {
  const options = inningsHighlights(db, ball);
  const selection = await model([
    { role: 'system', content: 'Select the three most interesting innings highlights. Reply with a JSON array of three distinct zero-based indices from the provided list. No other text.' },
    { role: 'user', content: JSON.stringify(options) }
  ]);
  let indices;
  try { indices = JSON.parse(selection); } catch { return; }
  if (!Array.isArray(indices) || indices.length !== 3 || new Set(indices).size !== 3 || !indices.every(i => Number.isInteger(i) && i >= 0 && i < options.length)) return;
  const highlights = indices.map(i => options[i]);
  db.prepare('UPDATE summaries SET highlights=? WHERE innings=?').run(JSON.stringify(highlights), ball.innings);
  broadcast({ type: 'summary', innings: ball.innings, highlights });
}
function modelConfigured() {
  return Boolean(process.env.LLM_URL && process.env.LLM_KEY && process.env.LLM_MODEL &&
    !process.env.LLM_KEY.startsWith('PASTE_') && !process.env.LLM_MODEL.startsWith('PASTE_'));
}
// Optional OpenAI-compatible provider.
async function model(messages) {
  if (!modelConfigured()) return null;
  try {
    const response = await fetch(process.env.LLM_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.LLM_KEY },
      body: JSON.stringify({ model: process.env.LLM_MODEL, messages, max_tokens: 256, temperature: 0 }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) { aiStatus.lastError = 'Provider HTTP ' + response.status; return null; }
    const content = (await response.json()).choices?.[0]?.message?.content?.trim() || null;
    if (!content) { aiStatus.lastError = 'Empty provider response'; return null; }
    aiStatus.lastSuccess = new Date().toISOString();
    aiStatus.lastError = null;
    return content;
  } catch {
    aiStatus.lastError = 'Provider request failed';
    return null;
  }
}
async function enrichCommentary(seq, ball) {
  if (!modelConfigured()) return;
  const lines = ball.wicket
    ? [ball.commentary, `${ball.bowler} removes ${ball.batter}.`]
    : ball.wide
      ? [ball.commentary, `Wide from ${ball.bowler}; one extra.`]
      : ball.runs === 0
        ? [ball.commentary, `${ball.batter} cannot score off ${ball.bowler}.`]
        : [ball.commentary, `${ball.batter} takes ${ball.runs} run${ball.runs === 1 ? '' : 's'} off ${ball.bowler}.`];
  // Reuse the model's choice for identical delivery facts to limit repeat requests.
  const key = JSON.stringify([ball.batter, ball.bowler, ball.runs, ball.wicket, ball.wide]);
  let pending = commentaryCache.get(key);
  if (!pending) {
    pending = model([
      { role: 'system', content: 'Choose the best factual one-line cricket commentary from the provided candidates. Reply with its zero-based index only.' },
      { role: 'user', content: JSON.stringify({ delivery: { runs: ball.runs, wicket: ball.wicket, wide: ball.wide, batter: ball.batter, bowler: ball.bowler }, candidates: lines }) }
    ]);
    commentaryCache.set(key, pending);
    if (commentaryCache.size > 512) commentaryCache.delete(commentaryCache.keys().next().value);
  }
  const choice = await pending;
  if (!['0', '1'].includes(choice)) commentaryCache.delete(key);
  if (!['0', '1'].includes(choice)) return;
  const commentary = lines[Number(choice)];
  db.prepare('UPDATE balls SET data=json_set(data, \'$.commentary\', ?) WHERE seq=?').run(commentary, seq);
  broadcast({ type: 'commentary', seq, commentary });
}
function json(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); }
async function body(req) {
  let value = '';
  for await (const chunk of req) { value += chunk; if (value.length > 10000) throw Error('Request too large'); }
  return JSON.parse(value || '{}');
}
function topScorer(s) {
  const played = s.batting.filter(p => p.balls || p.runs);
  if (!played.length) return 'There is no batting data yet.';
  const max = Math.max(...played.map(p => p.runs));
  const leaders = played.filter(p => p.runs === max);
  if (leaders.length > 1) return `${leaders.map(p => p.name).join(' and ')} share the lead with ${max} runs each.`;
  return `${leaders[0].name} leads the innings with ${max} runs from ${leaders[0].balls} balls.`;
}
function answer(question) {
  const s = current();
  const q = String(question).toLowerCase().trim().replace(/[?!.]+$/, '').replace(/\s+/g, ' ')
    .replace(/\bwhat['’]s\b/g, 'what is').replace(/\bwho['’]s\b/g, 'who is');
  const scope = '(?: (?:right now|currently|in this innings|in the current innings|in this match|in the match))?';
  const matches = pattern => new RegExp('^(?:' + pattern + ')' + scope + '$').test(q);
  if (matches('who (?:is batting|are batting|is at the crease|are at the crease)|(?:current )?batters|(?:current )?batsmen')) {
    if (s.wickets >= 10 || s.legal >= 120) return 'The innings has ended.';
    return `${s.batting[s.striker].name} and ${s.batting[s.nonStriker].name} are at the crease.`;
  }
  const playerQuestion = /^(?:how many runs has (.+?) (?:scored|got)|what is (.+?)(?:['’]s) (?:score|runs)|(.+?)(?:['’]s) score)(?: (?:right now|in this innings|in this match))?$/.exec(q);
  if (playerQuestion) {
    const name = (playerQuestion[1] || playerQuestion[2] || playerQuestion[3]).trim();
    const matches = s.batting.filter(p => {
      const full = p.name.toLowerCase().replace(/\./g, '');
      const surname = full.split(' ').at(-1);
      return name.replace(/\./g, '') === full || name === surname ||
        (name.endsWith(' ' + surname) && name[0] === full[0]);
    });
    if (matches.length !== 1) return 'I could not identify that batter in the current innings.';
    const player = matches[0];
    return `${player.name} has ${player.runs} runs from ${player.balls} balls in this innings.`;
  }
  const boundaryQuestion = /^who (?:has |has hit |hit )?(?:the )?most (sixes|fours|boundaries)(?: (?:in this innings|in this match|right now))?$/.exec(q);
  if (boundaryQuestion) {
    const target = boundaryQuestion[1];
    const rows = db.prepare(`
      SELECT json_extract(data, '$.batter') AS batter, COUNT(*) AS count
      FROM balls WHERE json_extract(data, '$.innings') = ?
        AND json_extract(data, '$.wide') = 0
        AND json_extract(data, '$.runs') IN (${target === 'sixes' ? '6' : target === 'fours' ? '4' : '4,6'})
      GROUP BY batter ORDER BY count DESC, batter
    `).all(s.innings);
    if (!rows.length) return `No ${target} have been recorded in this innings.`;
    const leaders = rows.filter(r => r.count === rows[0].count).map(r => r.batter).join(' and ');
    return `${leaders} ${rows.filter(r => r.count === rows[0].count).length > 1 ? 'lead' : 'leads'} with ${rows[0].count} ${target} in this innings.`;
  }
  if (matches('what (?:was|happened on) (?:the )?last ball|last ball')) {
    const row = db.prepare('SELECT data FROM balls ORDER BY seq DESC LIMIT 1').get();
    return row ? JSON.parse(row.data).commentary : 'No deliveries have been recorded yet.';
  }
  if (matches('who (?:is|was) (?:the )?(?:top|highest|leading) scor(?:er|ing batter)|who (?:has|has scored) (?:the )?most runs|(?:the )?top scorer')) {
    return topScorer(s);
  }
  if (matches('(?:what is |what s |whats )?(?:the )?(?:current )?(?:run rate|rate per over|rr)')) return s.legal ? `The current run rate is ${(s.runs*6/s.legal).toFixed(2)} runs per over.` : 'Run rate is unavailable before the first legal ball.';
  if (matches('(?:what is |what s |whats |how many )?(?:the )?(?:current )?(?:score|wicket|wickets|overs|runs|total)(?: (?:are there|have been scored|have fallen))?')) return `The score is ${s.runs}/${s.wickets} after ${Math.floor(s.legal/6)}.${s.legal%6} overs.`;
  return 'I can answer questions about the current score, wickets, overs, run rate and top scorer using the stored match data.';
}
async function askMatch(question) {
  // The model selects a supported statistic. The scorecard supplies every number.
  const fallback = answer(question);
  // These answers already use exact stored player and delivery figures.
  if (/at the crease\.|in this innings\.|could not identify that batter|have been recorded in this innings/.test(fallback)) return fallback;
  if (!modelConfigured()) return fallback;
  const intent = await model([
    { role: 'system', content: 'Classify a question about the current simulated innings. Reply with one label only: TOP for leading batter, RATE for current run rate, SCORE for current team score, wickets or overs, BATTING for current batters, LAST for the last delivery, FOURS for most fours, SIXES for most sixes, BOUNDARIES for most boundaries, or UNSUPPORTED for anything else including other matches, history and predictions.' },
    { role: 'user', content: String(question).slice(0,300) }
  ]).catch(() => null);
  if (intent === 'UNSUPPORTED') return 'I can answer questions about the current score, wickets, overs, run rate and top scorer using the stored match data.';
  const canonical = {
    TOP: 'Who is the top scorer?', RATE: 'What is the current run rate?',
    SCORE: 'What is the score?', BATTING: 'Who is batting?', LAST: 'What happened on the last ball?',
    FOURS: 'Who has hit the most fours?', SIXES: 'Who has hit the most sixes?',
    BOUNDARIES: 'Who has hit the most boundaries?'
  };
  if (!Object.hasOwn(canonical, intent)) return fallback;
  if (fallback.startsWith('I can answer')) {
    const q = String(question).toLowerCase();
    const terms = { TOP: /top|highest|leading|most runs/, RATE: /run rate|rate per over|\brr\b/,
      SCORE: /score|wickets?|overs?|runs|total/, BATTING: /batting|crease|batters|batsmen/,
      LAST: /last (?:ball|delivery)/, FOURS: /most fours/, SIXES: /most sixes/, BOUNDARIES: /most boundaries/ };
    if (/\b(?:last (?!ball|delivery)|previous|career|history|tomorrow|will|predict|ipl|world cup)\b|\d/.test(q) || !terms[intent].test(q)) return fallback;
    return answer(canonical[intent]);
  }
  if (!['TOP','RATE','SCORE'].includes(intent)) return fallback;
  const expected = /leads the innings|no batting data/.test(fallback) ? 'TOP'
    : /share the lead/.test(fallback) ? 'TOP'
    : /run rate|Run rate/.test(fallback) ? 'RATE' : 'SCORE';
  if (intent !== expected) return fallback;
  const s = current();
  if (intent === 'TOP') {
    return topScorer(s);
  }
  if (intent === 'RATE') return s.legal ? `The current run rate is ${(s.runs*6/s.legal).toFixed(2)} runs per over.` : 'Run rate is unavailable before the first legal ball.';
  return `The score is ${s.runs}/${s.wickets} after ${Math.floor(s.legal/6)}.${s.legal%6} overs.`;
}
const chatTimes = new Map();
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/health') return json(res, 200, { status: 'ok' });
    if (req.method === 'GET' && p === '/api/ai/status') return json(res, 200, { configured: modelConfigured(), ...aiStatus });
    if (req.method === 'GET' && p === '/api/matches') return json(res, 200, [{ id: 'demo', name: 'India vs New Zealand', format: 'T20', venue: 'Wankhede Stadium, Mumbai', status: 'live', state: current() }]);
    if (req.method === 'GET' && p === '/api/matches/demo') {
      const recent = db.prepare('SELECT seq, data FROM balls ORDER BY seq DESC LIMIT 80').all().reverse().map(r => ({ ...JSON.parse(r.data), type: 'ball', seq: r.seq }));
      return json(res, 200, { id: 'demo', state: current(), balls: recent });
    }
    // A JSON content type and a matching Origin stop other sites from posting with a fan's cookie.
    if (req.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return json(res, 415, { error: 'Send application/json' });
      const origin = req.headers.origin;
      if (origin && URL.parse(origin)?.host !== req.headers.host) return json(res, 403, { error: 'Cross-origin request refused' });
    }
    if (req.method === 'GET' && p === '/api/auth/me') return json(res, 200, { user: auth.userFor(req) });
    const account = req.method === 'POST' && p.match(/^\/api\/auth\/(signup|login|logout)$/);
    if (account) {
      const result = account[1] === 'logout' ? auth.logout(req) : await auth[account[1]](req, await body(req) || {});
      if (result.error) return json(res, result.status, { error: result.error });
      res.setHeader('Set-Cookie', result.cookie);
      return json(res, account[1] === 'signup' ? 201 : 200, { user: result.user || null });
    }
    const match = p.match(/^\/api\/matches\/([^/]+)\/(balls|predictions|leaderboard|chat|ask|simulate|summary)$/);
    if (match) {
      if (match[1] !== 'demo') return json(res, 404, { error: 'Match not found' });
      const action = match[2];
      if (req.method === 'GET' && action === 'summary') {
        const row = db.prepare('SELECT * FROM summaries ORDER BY innings DESC LIMIT 1').get();
        return json(res, 200, { summary: row ? { innings: row.innings, highlights: JSON.parse(row.highlights) } : null });
      }
      if (req.method === 'GET' && action === 'balls') return json(res, 200, { balls: ballsSince(Math.max(0, Number(url.searchParams.get('since')) || 0)) });
      if (req.method === 'GET' && action === 'leaderboard') return json(res, 200, { leaderboard: db.prepare('SELECT fan, SUM(points) AS points FROM predictions WHERE points IS NOT NULL GROUP BY fan ORDER BY points DESC, fan LIMIT 20').all() });
      if (req.method === 'GET' && action === 'chat') return json(res, 200, { messages: db.prepare('SELECT * FROM chat ORDER BY id DESC LIMIT 50').all().reverse() });
      if (req.method === 'POST' && action === 'ask') { const b = await body(req); return json(res, 200, { answer: await askMatch(b.question || '') }); }
      if (req.method === 'POST' && action === 'predictions') {
        const user = auth.userFor(req);
        if (!user) return json(res, 401, { error: 'Log in to predict' });
        const b = await body(req), s = current();
        if (!Number.isInteger(b.innings) || !Number.isInteger(b.over) || !['0-5','6-10','11+'].includes(b.bucket)) return json(res, 400, { error: 'Invalid prediction' });
        const next = Math.floor(s.legal / 6) + (s.overStarted ? 1 : 0);
        if (b.innings !== s.innings || b.over !== next || next >= 20 || s.wickets >= 10) return json(res, 409, { error: 'Prediction window closed' });
        try { db.prepare('INSERT INTO predictions VALUES (?, ?, ?, ?, NULL)').run(user.username, b.innings, b.over, b.bucket); }
        catch { return json(res, 409, { error: 'Already predicted' }); }
        return json(res, 201, { ok: true });
      }
      if (req.method === 'POST' && action === 'chat') {
        const user = auth.userFor(req);
        if (!user) return json(res, 401, { error: 'Log in to chat' });
        const b = await body(req), fan = user.username, text = String(b.text || '').trim();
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
      if (req.method === 'POST' && action === 'simulate') {
        const user = auth.userFor(req);
        if (!user) return json(res, 401, { error: 'Log in as an admin to simulate' });
        if (user.role !== 'admin') return json(res, 403, { error: 'Admin role required' });
        const { balls = 1 } = await body(req);
        if (!Number.isInteger(balls) || balls < 1 || balls > 36) return json(res, 422, { error: 'balls must be a whole number from 1 to 36' });
        const delivered = [];
        for (let i = 0; i < balls; i++) delivered.push(advance());
        return json(res, 200, { balls: delivered, state: current() });
      }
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
  const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
  clients.set(socket, since);
  for (const ball of ballsSince(since)) sendBall(socket, ball);
  socket.on('data', data => { if ((data[0] & 15) === 8) socket.end(Buffer.from([0x88, 0])); });
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
});
async function start() {
  await auth.ensureAdmin(process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
  if (process.env.SIMULATOR !== '0') {
    if (!db.prepare('SELECT seq FROM balls LIMIT 1').get()) {
      for (let i = 0; i < 24; i++) advance();
    }
    setInterval(() => { try { advance(); } catch (error) { console.error(error.message); } }, 2500);
  }
  server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Krikbuzz Live listening on ' + (process.env.PORT || 3000)));
}
if (require.main === module) start().catch(error => { console.error(error.message); process.exit(1); });
module.exports = { server, db, auth, advance, ballsSince, current, answer };
