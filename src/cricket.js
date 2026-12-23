export const teams = [
  { code: 'MUM', name: 'Mumbai Mariners', players: ['Arjun Mehta', 'Rohan Kulkarni', 'Dev Patel', 'Vihaan Shah', 'Ishaan Rao', 'Kabir Joshi', 'Neil Desai', 'Aarav Naik', 'Kunal Sethi', 'Aditya Parmar', 'Manav Kale'] },
  { code: 'BLR', name: 'Bengaluru Bolts', players: ['Rishi Gowda', 'Pranav Bhat', 'Siddharth Rao', 'Aryan Shetty', 'Nikhil Hegde', 'Dhruv Kumar', 'Vivek Pai', 'Kiran Das', 'Amit Reddy', 'Sahil Nair', 'Varun Iyer'] },
];

export const buckets = ['0-5', '6-10', '11+'];
export const bucketOf = runs => runs <= 5 ? buckets[0] : runs <= 10 ? buckets[1] : buckets[2];
export const pointsFor = (guess, answer) => [10, 3, 0][Math.abs(buckets.indexOf(guess) - buckets.indexOf(answer))];
export const oversOf = legal => `${Math.floor(legal / 6)}.${legal % 6}`;
export const oversPerInnings = 5;

export function newInnings(innings = 1, target = null) {
  return {
    innings, game: Math.ceil(innings / 2), battingTeam: teams[(innings - 1) % 2].code, target,
    runs: 0, wickets: 0, legal: 0, overRuns: 0, deliveriesInOver: 0,
    striker: 0, nonStriker: 1, nextBatter: 2, freeHit: false, complete: false,
  };
}

export function scorecard(state) {
  const { innings, game, battingTeam, target, runs, wickets, legal, complete } = state;
  return {
    innings, game, battingTeam, target, runs, wickets, legal, complete,
    overs: oversOf(legal), runRate: legal ? Number((runs * 6 / legal).toFixed(2)) : 0,
  };
}

export function outcome(state, random = Math.random) {
  const draw = random();
  if (draw < .035) return { kind: 'wide', batRuns: 0, extras: 1 };
  if (draw < .055) return { kind: 'no-ball', batRuns: random() < .35 ? 4 : 0, extras: 1 };
  if (draw < .105 && !state.freeHit) return { kind: 'wicket', batRuns: 0, extras: 0 };
  if (draw < .35) return { kind: 'runs', batRuns: 0, extras: 0 };
  if (draw < .66) return { kind: 'runs', batRuns: 1, extras: 0 };
  if (draw < .79) return { kind: 'runs', batRuns: 2, extras: 0 };
  if (draw < .81) return { kind: 'runs', batRuns: 3, extras: 0 };
  return { kind: 'runs', batRuns: draw < .94 ? 4 : 6, extras: 0 };
}

export function playDelivery(previous, event) {
  const state = { ...previous };
  const { kind, batRuns, extras } = event;
  const legal = kind !== 'wide' && kind !== 'no-ball';
  const wicket = kind === 'wicket';
  const batting = teams[(state.innings - 1) % 2];
  const fielding = teams[state.innings % 2];
  const over = Math.floor(state.legal / 6) + 1;
  const ball = {
    ...event, legal, wicket, runs: batRuns + extras,
    innings: state.innings, game: state.game, over, delivery: state.deliveriesInOver + 1,
    ball: `${over - 1}.${state.legal % 6 + 1}`,
    batter: batting.players[state.striker], bowler: fielding.players[10 - (over - 1) % 5],
  };
  state.runs += ball.runs;
  state.overRuns += ball.runs;
  state.deliveriesInOver += 1;
  if (legal) state.legal += 1;
  if (wicket) {
    state.wickets += 1;
    if (state.wickets < 10) state.striker = state.nextBatter++;
  }
  if (batRuns % 2) [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
  state.freeHit = kind === 'no-ball' || (!legal && state.freeHit);
  const overEnded = legal && state.legal % 6 === 0;
  const reachedTarget = state.target !== null && state.runs >= state.target;
  state.complete = state.wickets === 10 || state.legal === oversPerInnings * 6 || reachedTarget;
  ball.score = scorecard(state);
  const settled = overEnded || state.complete ? { innings: state.innings, over, runs: state.overRuns } : null;
  if (overEnded) {
    [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
    state.overRuns = 0;
    state.deliveriesInOver = 0;
  }
  return { state, ball, settled };
}

export function upcoming(state) {
  if (state.complete) return { innings: state.innings + 1, over: 1 };
  const over = Math.floor(state.legal / 6) + 1;
  if (!state.deliveriesInOver) return { innings: state.innings, over };
  return over < oversPerInnings ? { innings: state.innings, over: over + 1 } : { innings: state.innings + 1, over: 1 };
}
