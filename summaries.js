function inningsHighlights(db, ball) {
  const score = ball.score;
  const top = [...score.batting].sort((a,b) => b.runs - a.runs)[0];
  const overs = db.prepare(`
    SELECT json_extract(data, '$.over') AS over_no, SUM(json_extract(data, '$.runs')) AS runs
    FROM balls WHERE json_extract(data, '$.innings') = ?
    GROUP BY over_no ORDER BY runs DESC, over_no LIMIT 1
  `).get(ball.innings);
  const highlights = [
    `India finished on ${score.runs}/${score.wickets} in ${score.overs} overs.`,
    `${top.name} led the batting with ${top.runs} runs from ${top.balls} balls.`,
    `The most productive over was over ${overs.over_no + 1}, with ${overs.runs} runs.`,
    `The innings run rate was ${score.runRate.toFixed(2)} runs per over.`
  ];
  return highlights;
}
module.exports = { inningsHighlights };
