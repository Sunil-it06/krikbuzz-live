const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('model adapter handles commentary, questions, moderation and highlights', async t => {
  const calls = [];
  let selectedCommentary;
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const prompt = messages[0].content;
    calls.push(prompt);
    if (prompt.includes('commentary') && !selectedCommentary) selectedCommentary = JSON.parse(messages[1].content).candidates[1];
    const content = prompt.includes('commentary') ? '1'
      : prompt.includes('Classify a question') ? 'TOP'
      : prompt.includes('Classify this chat') ? (messages[1].content === 'blocked test' ? 'BLOCK' : 'ALLOW')
      : prompt.includes('innings highlights') ? '[3,1,2]' : '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  process.env.DB_PATH = ':memory:';
  process.env.LLM_URL = 'http://127.0.0.1:' + provider.address().port;
  process.env.LLM_KEY = 'local-test';
  process.env.LLM_MODEL = 'local-test';
  const { server, db, advance, current } = require('../server');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); provider.close(); db.close(); });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/matches/demo/';
  const signup = await fetch(base.replace('matches/demo/', 'auth/signup'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Test', password: 'test-password' })
  });
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const post = (route, data) => fetch(base + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(data)
  });
  async function waitFor(check) {
    const deadline = Date.now() + 4000;
    while (!check()) {
      if (Date.now() > deadline) throw Error('Model result did not arrive');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  advance();
  await waitFor(() => selectedCommentary && JSON.parse(db.prepare('SELECT data FROM balls WHERE seq=1').get().data).commentary === selectedCommentary);
  const answer = await (await post('ask', { question: 'Who is the top scorer?' })).json();
  assert.ok(typeof answer.answer === 'string');
  const paraphrase = await (await post('ask', { question: 'Which batter has the most runs so far?' })).json();
  assert.match(paraphrase.answer, /leads the innings|share the lead|no batting data/);
  assert.equal((await post('chat', { text: 'blocked test' })).status, 422);
  assert.equal((await post('chat', { text: 'Nice shot' })).status, 201);
  const state = { ...current(), legal: 119, wickets: 0 };
  db.prepare('UPDATE state SET value=? WHERE id=1').run(JSON.stringify(state));
  while (current().innings === 1 && current().legal < 120) advance();
  await waitFor(() => {
    const row = db.prepare('SELECT highlights FROM summaries WHERE innings=1').get();
    return row && JSON.parse(row.highlights)[0].includes('run rate');
  });
  assert.ok(calls.some(p => p.includes('Classify a question')));
  assert.ok(calls.some(p => p.includes('Classify this chat')));
});
