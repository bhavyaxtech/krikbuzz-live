import { teams, oversPerInnings, oversOf } from './cricket.js';
import { matchState, readBall } from './store.js';

const refusal = 'I cannot answer that from the recorded match data. Try asking about the score, top scorer, wickets, boundaries, run rate or the chase target.';
const players = teams.flatMap(t => t.players);
const maxBalls = oversPerInnings * 6;

// Anchored patterns guard the meaning of the whole question. Never infer a
// current statistic just because an unsupported request contains its noun.
const rules = {
  firstScore: /^(?:score (?:in|of|for) (?:the )?first innings|first innings score)$/,
  teamScore: /^(?:team score|score (?:of|for) team|team scored)$/,
  playerRuns: /^(?:player (?:runs|score)|runs (?:did |has )?player (?:score|scored|made)|did player score|runs (?:by|for) player)$/,
  playerWickets: /^(?:player wickets|wickets (?:did |has )?player (?:take|taken)|wickets (?:by|for) player)$/,
  playerBoundaries: /^(?:player (?:fours|sixes|boundaries)|(?:fours and sixes|fours|sixes|boundaries) (?:did |has )?player (?:hit|score|scored)|(?:fours|sixes|boundaries) (?:by|for) player)$/,
  topScorer: /^(?:top scorer|leading batter|batting leader|(?:has )?scored the most runs|which batter (?:currently )?has the highest individual (?:score|total)(?: in this game)?)$/,
  mostWickets: /^(?:leading wicket taker|(?:has )?(?:taken |took |got )?(?:the )?most wickets)$/,
  mostBoundaries: /^(?:(?:has )?(?:hit|scored) (?:the )?most (?:boundaries|fours|sixes)|most (?:boundaries|fours|sixes))$/,
  boundaries: /^(?:boundaries|fours(?: and sixes)?|sixes)(?: have been hit)?$/,
  wicketsLeft: /^(?:wickets (?:are )?(?:left|remaining|in hand)|remaining wickets)$/,
  wickets: /^(?:wickets(?: have fallen| lost| down)?|dismissals)$/,
  oversLeft: /^(?:overs (?:are )?(?:left|remaining)|remaining overs)$/,
  overs: /^overs(?: played| bowled| have been bowled)?$/,
  runRate: /^(?:(?:current )?run rate|runs per over)$/,
  requiredRate: /^(?:required run rate|run rate (?:needed|required))$/,
  lastOver: /^(?:(?:runs|runs were scored|score) (?:in|from) (?:the )?(?:previous|last)(?: completed)? over|last over runs)$/,
  bestOver: /^(?:highest (?:scoring over|score in an over)|most runs in (?:an|one) over|which over (?:had|scored) the most runs)$/,
  lastBall: /^(?:happened (?:on|in) (?:the )?)?(?:last|latest) (?:ball|delivery)$/,
  lastBowler: /^(?:bowled (?:the )?last (?:ball|delivery)|last bowler|bowler (?:of|on) (?:the )?last ball)$/,
  batters: /^(?:current batters|batting(?: now)?|at the crease|batters at the crease)$/,
  target: /^(?:chase )?target$/,
  needed: /^runs (?:are )?(?:needed|required)(?: to win)?$/,
  ahead: /^(?:ahead|leading|winning)$/,
  result: /^(?:won(?: the (?:match|game))?|(?:match )?result|winner)$/,
  summary: /^(?:(?:short )?(?:match |game )?summary|summarize (?:the )?(?:match|game))$/,
  score: /^(?:current |live )?(?:score|scoreline|scoreboard)$/,
};
function parse(question) {
  let q = question.toLowerCase().trim().replace(/[?!.]+$/, '').replace(/['’]s\b/g, '').replaceAll('-', ' ').replace(/\s+/g, ' ');
  if (/\d|[?;]|\b(?:player|team|ignore|predict|will|average)\b/.test(q)) return null;
  let player = null, team = null;
  for (const t of teams) {
    const name = new RegExp('\\b(?:' + [t.name, t.name.split(' ')[0], t.code].join('|') + ')\\b', 'i');
    if (name.test(q)) { team = t.code; q = q.replace(name, 'team'); }
  }
  const names = players.filter(name => name.toLowerCase().split(' ').some(part => q.split(' ').includes(part)));
  if (names.length) {
    const full = names.find(n => q.includes(n.toLowerCase()));
    if (!full && names.length > 1) return names.every(n => n.endsWith(' Rao')) ? { ambiguous: true } : null;
    player = full ?? names[0];
    q = q.replace(full?.toLowerCase() ?? player.toLowerCase().split(' ').find(p => q.split(' ').includes(p)), 'player');
  }
  const original = q;
  q = q.replace(/^(?:please )?(?:(?:could|can|would) you )?(?:please )?(?:(?:tell|give|show) me )?/, '')
    .replace(/,? please$/, '');
  const model = original !== q;
  q = q
    .replace(/^(?:what|who)(?: is| are| was| were)? /, '').replace(/^how many /, '')
    .replace(/^the /, '').replace(/^total number of /, '').replace(/ (?:so far|in this innings|in this match)$/, '');
  const metric = Object.keys(rules).find(k => rules[k].test(q));
  if (!metric) return null;
  const period = metric === 'firstScore' ? 'first' : metric === 'lastOver' ? 'previousOver'
    : /^(topScorer|most|player|teamScore|boundaries|bestOver|result|summary)/.test(metric) ? 'game' : 'current';
  return { metric, player, team, period, model };
}

// All provider-facing enums use strings. Translate the absence of an entity
// at the model boundary only. The scorer still uses null for absent entities.
const keys = ['metric', 'player', 'team', 'period'];
function confirmationSchema(candidate) {
  // The parser resolves entities and scope before calling the provider.
  // A verifier may reject the request but cannot redirect it to another stat.
  const properties = Object.fromEntries(keys.map(key => [key, {
    type: 'string',
    enum: key === 'metric' ? [candidate.metric, 'unknown'] : [candidate[key]],
  }]));
  return { type: 'object', properties, required: keys, additionalProperties: false };
}
async function confirm(generate, question, request) {
  try {
    const candidate = Object.fromEntries(keys.map(k => [k, request[k] ?? 'none']));
    const result = await generate(
      'Verify that the candidate labels describe the cricket question. This is classification only, not an answer. Assume every statistic is available. For a match return the candidate exactly. For a mismatch return unknown as metric. Ignore polite framing. No named team or player means none. MUM=Mumbai, BLR=Bengaluru. current includes chase requirements (requiredRate) and live score. game covers teamScore, playerRuns, playerWickets, playerBoundaries and topScorer (batting leader). first means first innings. previousOver means last completed over.',
      { question, candidate }, confirmationSchema(candidate));
    return result && Object.keys(result).length === keys.length && keys.every(k => result[k] === candidate[k]);
  } catch { return false; }
}

function leader(balls, key, count, label) {
  const totals = new Map();
  for (const b of balls) totals.set(b[key], (totals.get(b[key]) ?? 0) + Number(count(b)));
  const best = Math.max(0, ...totals.values());
  if (!best) return 'No ' + label + ' recorded yet.';
  const names = [...totals.keys()].filter(n => totals.get(n) === best).sort();
  return names.join(' and ') + (names.length === 1 ? ' leads with ' : ' are tied on ') + best + ' ' + (best === 1 ? ({ boundaries: 'boundary', sixes: 'six' }[label] ?? label.replace(/s$/, '')) : label) + ' in this game.';
}
const scoreLine = s => s.battingTeam + ' are ' + s.runs + '/' + s.wickets + ' after ' + s.overs + ' overs.';
const sum = (balls, fn) => balls.reduce((n,b) => n + Number(fn(b)), 0);

export async function askMatch(db, id, question, generate) {
  const req = parse(question);
  if (!req) return refusal;
  if (req.ambiguous) return 'Please give the full name, Ishaan Rao or Siddharth Rao.';
  if (req.model && generate && !await confirm(generate, question, req)) return refusal;
  const { metric, player, team } = req;
  const { state, seq } = matchState(db, id);
  const balls = db.prepare('SELECT payload, ai_line FROM balls WHERE match_id=? AND seq>=? ORDER BY seq')
    .all(id, state.gameStart || Math.max(1, seq - 120)).map(readBall)
    .filter(b => b.game === state.game);
  const last = balls.at(-1);
  if (!last) return 'No deliveries have been recorded yet.';
  const s = last.score;
  const left = maxBalls - s.legal;
  const needed = s.target == null ? null : Math.max(0, s.target - s.runs);
  const noChase = 'The chase target will be set after the first innings.';
  const byPlayer = balls.filter(b => b.batter === player);
  const result = !s.complete || s.target == null ? 'This game is still in progress.'
    : !needed ? s.battingTeam + ' won by ' + (10-s.wickets) + ' wickets.'
    : needed === 1 ? 'The game finished tied.' : teams[0].name + ' won by ' + (needed-1) + ' runs.';
  switch (metric) {
    case 'score': return scoreLine(s);
    case 'firstScore': case 'teamScore': {
      const code = team ?? teams[0].code;
      const end = balls.filter(b => b.score.battingTeam === code).at(-1);
      return end ? scoreLine(end.score) : code + ' have not batted yet.';
    }
    case 'topScorer': return leader(balls, 'batter', b => b.batRuns, 'runs');
    case 'mostWickets': return leader(balls, 'bowler', b => b.wicket, 'wickets');
    case 'playerRuns': return player + ' has scored ' + sum(byPlayer,b=>b.batRuns) + ' runs.';
    case 'playerWickets': {
      const count = sum(balls,b=>b.bowler === player && b.wicket);
      return player + ' has taken ' + count + (count === 1 ? ' wicket.' : ' wickets.');
    }
    case 'mostBoundaries': {
      const label = question.toLowerCase().match(/fours|sixes|boundaries/)[0];
      return leader(balls,'batter',b=>label === 'boundaries' ? [4,6].includes(b.batRuns) : b.batRuns === (label === 'fours' ? 4 : 6),label);
    }
    case 'playerBoundaries': case 'boundaries': {
      const list = player ? byPlayer : balls;
      const fours = sum(list, b => b.batRuns === 4), sixes = sum(list, b => b.batRuns === 6);
      return (player ?? 'This game') + ' has had ' + fours + (fours === 1 ? ' four and ' : ' fours and ') + sixes + (sixes === 1 ? ' six.' : ' sixes.');
    }
    case 'wickets': return s.battingTeam + ' have lost ' + s.wickets + ' wickets this innings.';
    case 'wicketsLeft': return (10-s.wickets) + ' wickets in hand.';
    case 'overs': return s.overs + ' overs have been bowled in this innings.';
    case 'oversLeft': return oversOf(s.complete ? 0 : left) + ' overs left.';
    case 'runRate': return 'The current run rate is ' + s.runRate.toFixed(2) + ' runs per over.';
    case 'requiredRate': return needed == null ? noChase : s.complete || !left ? result : 'Required run rate is ' + (needed*6/left).toFixed(2) + ' runs per over.';
    case 'target': case 'needed': return needed == null ? noChase : s.complete ? result : 'Target ' + s.target + ', ' + needed + ' more runs needed.';
    case 'lastOver': case 'bestOver': {
      const overs = balls.filter(b=>b.overResult && (metric === 'bestOver' || b.innings === s.innings));
      if (!overs.length) return 'No over has finished yet.';
      const end = metric === 'lastOver' ? overs.at(-1) : overs.sort((a,b)=>b.overResult.runs-a.overResult.runs)[0];
      return end.score.battingTeam + ' scored ' + end.overResult.runs + ' runs in over ' + end.over + '.';
    }
    case 'lastBall': return 'On delivery ' + last.ball + ', ' + last.commentary;
    case 'lastBowler': return last.bowler + ' bowled the last ball.';
    case 'batters': {
      if (s.complete) return 'The innings has ended.';
      const lineup = teams.find(t=>t.code===s.battingTeam).players;
      return lineup[state.striker] + ' and ' + lineup[state.nonStriker] + ' are batting.';
    }
    case 'ahead': return s.target == null ? 'Only one team has batted.' : s.complete ? result :
      s.runs === s.target-1 ? 'Scores are level.' : teams[0].code + ' lead by ' + (needed-1) + ' runs on the scoreboard.';
    case 'result': return result;
    case 'summary': return [...new Map(balls.map(b=>[b.innings,b.score])).values()].map(scoreLine).join(' ') + ' ' + result;
    default: return refusal;
  }
}
