const players = ['A. Sharma', 'R. Gill', 'V. Kohli', 'S. Yadav', 'H. Pandya', 'R. Pant', 'R. Jadeja', 'A. Patel', 'J. Bumrah', 'K. Yadav', 'M. Siraj'];
const bowlers = ['T. Boult', 'M. Henry', 'M. Santner', 'I. Sodhi', 'L. Ferguson'];
function initialState() {
  return { innings: 1, legal: 0, runs: 0, wickets: 0, striker: 0, nonStriker: 1, batting: players.map(name => ({ name, runs: 0, balls: 0 })), overRuns: 0, overStarted: false };
}
function bucket(n) { return n <= 5 ? '0-5' : n <= 10 ? '6-10' : '11+'; }
function deliver(previous, random = Math.random) {
  let s = structuredClone(previous);
  if (s.legal >= 120 || s.wickets >= 10) s = { ...initialState(), innings: s.innings + 1 };
  const over = Math.floor(s.legal / 6);
  s.overStarted = true;
  const striker = s.striker;
  const roll = random();
  const wide = roll < 0.045;
  const wicket = !wide && roll < 0.105 && s.wickets < 10;
  const runs = wide ? 1 : wicket ? 0 : roll < 0.27 ? 0 : roll < 0.57 ? 1 : roll < 0.69 ? 2 : roll < 0.87 ? 4 : 6;
  const batter = players[striker];
  const bowler = bowlers[Math.floor(over / 2) % bowlers.length];
  s.runs += runs;
  s.overRuns += runs;
  if (!wide) {
    s.legal++;
    s.batting[striker].balls++;
    s.batting[striker].runs += runs;
    if (wicket) { s.wickets++; s.striker = Math.min(10, s.wickets + 1); }
    else if (runs % 2) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
    if (s.legal % 6 === 0) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
  }
  const completed = s.legal % 6 === 0 && !wide;
  const inningsEnd = s.legal >= 120 || s.wickets >= 10;
  const overTotal = completed || inningsEnd ? s.overRuns : null;
  if (completed || inningsEnd) { s.overRuns = 0; s.overStarted = false; }
  const commentary = wide ? `${bowler} strays wide for an extra.` : wicket ? `Wicket! ${batter} departs.` : runs === 4 ? `Four! ${batter} finds the boundary.` : runs === 6 ? `Six! ${batter} clears the rope.` : runs === 0 ? `Dot ball from ${bowler}.` : `${batter} takes ${runs} run${runs === 1 ? '' : 's'}.`;
  const ball = { innings: s.innings, over, ball: wide ? s.legal % 6 + 1 : (s.legal - 1) % 6 + 1, runs, wide, wicket, batter, bowler, commentary, overTotal, inningsEnd, score: { runs: s.runs, wickets: s.wickets, legal: s.legal, overs: `${Math.floor(s.legal / 6)}.${s.legal % 6}`, runRate: s.legal ? +(s.runs * 6 / s.legal).toFixed(2) : 0, batting: s.batting } };
  return { state: s, ball };
}
module.exports = { initialState, deliver, bucket };
