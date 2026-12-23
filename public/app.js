const $ = id => document.getElementById(id);
const fan = localStorage.getItem('krikbuzz-fan') || ('Fan ' + Math.random().toString(36).slice(2,8).toUpperCase());
localStorage.setItem('krikbuzz-fan', fan);
let seq = 0, state = null, balls = [], messages = [], socket, retry, predicted = '';
const api = async (path, data) => {
  const r = await fetch('/api/matches/demo/' + path, data === undefined ? {} : { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(data) });
  const result = await r.json();
  if (!r.ok) throw Error(result.error || 'Request failed');
  return result;
};
function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function render() {
  const latest = balls[0];
  if (!latest) return;
  const s = latest.score;
  state = { innings: latest.innings, legal: s.legal, overStarted: latest.overTotal === null };
  $('innings').textContent = latest.innings;
  $('score').textContent = s.runs + '/' + s.wickets;
  $('overs').textContent = s.overs + ' overs';
  $('rate').textContent = 'RR ' + Number(s.runRate).toFixed(2);
  $('progress-fill').style.width = Math.min(100, s.legal / 120 * 100) + '%';
  $('remaining').textContent = ((120 - s.legal) / 6).toFixed(1).replace('.0','') + ' overs left';
  const next = Math.floor(s.legal/6) + (state.overStarted ? 1 : 0);
  const ending = latest.inningsEnd || s.wickets >= 10 || s.legal >= 120;
  $('prediction-window').textContent = next < 20 && !ending ? 'Choose the runs for over ' + (next+1) + ' before it starts.' : 'Innings ending soon.';
  const key = latest.innings + ':' + next;
  if (predicted !== key) { $('prediction-status').textContent = ''; }
  for (const button of $('choices').querySelectorAll('button')) button.disabled = predicted === key || next >= 20 || ending;
  const feed = $('feed'); feed.replaceChildren();
  for (const b of balls.slice(0,80)) {
    const row = element('div', undefined, 'delivery');
    row.append(element('time', b.over + '.' + b.ball), element('span', b.wicket ? 'W' : b.wide ? 'WD' : String(b.runs), 'ball-chip ' + (b.wicket ? 'wicket' : b.runs >= 4 ? 'boundary' : '')));
    const detail = element('div');
    detail.append(element('p', b.commentary), element('small', b.bowler + ' to ' + b.batter));
    row.append(detail); feed.append(row);
  }
  const table = $('batting'); table.replaceChildren();
  for (const batter of s.batting.filter(b => b.balls || b.runs)) {
    const row = element('tr');
    for (const value of [batter.name, batter.runs, batter.balls, batter.balls ? (100*batter.runs/batter.balls).toFixed(1) : '—']) row.append(element('td', value));
    table.append(row);
  }
  try { localStorage.setItem('krikbuzz-score', JSON.stringify(balls.slice(0,80))); } catch {}
}
function addBall(b) {
  if (b.seq <= seq) return;
  seq = b.seq; balls.unshift(b); balls = balls.slice(0,80); render();
  if (b.overTotal !== null) refreshLeaderboard();
}
function renderChat() {
  const box = $('messages'); box.replaceChildren();
  if (!messages.length) { box.append(element('p','Start the conversation.','muted')); return; }
  for (const m of messages.slice(-50)) {
    const row = element('div', undefined, 'message');
    row.append(element('strong',m.fan), document.createTextNode(m.text)); box.append(row);
  }
  box.scrollTop = box.scrollHeight;
}
function renderSummary(summary) {
  if (!summary) return;
  const box = $('summary'); box.replaceChildren();
  box.append(element('p', 'Innings ' + summary.innings));
  const list = element('ul');
  for (const line of summary.highlights) list.append(element('li', line));
  box.append(list);
}
async function refreshLeaderboard() {
  try {
    const { leaderboard } = await api('leaderboard');
    const box = $('leaderboard'); box.replaceChildren();
    if (!leaderboard.length) { box.textContent = 'No scored predictions yet.'; return; }
    leaderboard.forEach((entry,i) => {
      const row = element('div', undefined, 'leader-row');
      row.append(element('span', (i+1) + '. ' + entry.fan), element('b',entry.points + ' pts')); box.append(row);
    });
  } catch { $('leaderboard').textContent = 'Leaderboard unavailable.'; }
}
async function refreshAiStatus() {
  try {
    const response = await fetch('/api/ai/status');
    if (!response.ok) throw Error();
    const ai = await response.json();
    $('ai-status').textContent = !ai.configured ? 'Local answers'
      : ai.lastError ? 'AI unavailable · local answers available'
      : ai.lastSuccess ? 'AI connected' : 'AI configured · connecting';
  } catch { $('ai-status').textContent = 'AI status unavailable'; }
}
function connect() {
  clearTimeout(retry);
  socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?matchId=demo&since=' + seq);
  socket.onopen = () => { $('connection').textContent = '● Connected'; $('connection').classList.add('online'); };
  socket.onmessage = event => {
    const data = JSON.parse(event.data);
    if (data.type === 'ball') addBall(data);
    if (data.type === 'chat') { if (!messages.some(m => m.id === data.message.id)) messages.push(data.message); renderChat(); }
    if (data.type === 'commentary') { const b = balls.find(x => x.seq === data.seq); if (b) { b.commentary = data.commentary; render(); } }
    if (data.type === 'summary') renderSummary(data);
  };
  socket.onclose = () => { $('connection').textContent = 'Reconnecting'; $('connection').classList.remove('online'); retry = setTimeout(connect, 1800); };
  socket.onerror = () => socket.close();
}
for (const button of $('choices').querySelectorAll('button')) button.addEventListener('click', async () => {
  if (!state) return;
  const over = Math.floor(state.legal/6) + (state.overStarted ? 1 : 0);
  try {
    await api('predictions', { fan, innings: state.innings, over, bucket: button.dataset.bucket });
    predicted = state.innings + ':' + over;
    $('prediction-status').textContent = 'Prediction saved.';
    for (const b of $('choices').querySelectorAll('button')) b.disabled = true;
  } catch (e) { $('prediction-status').textContent = e.message; }
});
$('ask-form').addEventListener('submit', async e => {
  e.preventDefault(); $('answer').textContent = 'Checking match data…';
  try { $('answer').textContent = (await api('ask', { question: $('question').value })).answer; }
  catch (err) { $('answer').textContent = err.message; }
});
$('chat-form').addEventListener('submit', async e => {
  e.preventDefault(); $('chat-status').textContent = '';
  try { const m = await api('chat', { fan, text: $('message').value }); if (!messages.some(x => x.id === m.id)) messages.push(m); renderChat(); $('message').value = ''; }
  catch (err) { $('chat-status').textContent = err.message; }
});
try {
  const cached = JSON.parse(localStorage.getItem('krikbuzz-score') || '[]');
  if (cached.length) { balls = cached; seq = cached[0].seq; render(); }
} catch {}
fetch('/api/matches/demo').then(r => {
  if (!r.ok) throw Error('Match unavailable');
  return r.json();
}).then(data => {
  if (data.balls.length) {
    balls = data.balls.reverse();
    seq = balls[0].seq;
    render();
  }
}).catch(() => {
  if (!balls.length) $('feed').textContent = 'Match data unavailable. Reconnecting…';
}).finally(connect);
api('chat').then(r => { const merged = new Map([...r.messages, ...messages].map(m => [m.id,m])); messages = [...merged.values()].sort((a,b)=>a.id-b.id); renderChat(); }).catch(() => {});
api('summary').then(r => renderSummary(r.summary)).catch(() => {});
refreshLeaderboard();
refreshAiStatus();
setInterval(refreshAiStatus, 15000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
