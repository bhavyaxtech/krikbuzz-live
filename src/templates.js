// Restrict claims to grammar supported by the scorer. Unrecognized words,
// names, numbers and unsupported shot descriptions fail closed.
const types = {
  'runs:1': 'a single|one run|one',
  'runs:0': 'a dot ball|no run|no runs|nothing',
  'runs:2': 'two runs|two|a pair of runs',
  'runs:3': 'three runs|three',
  'runs:4': 'four runs|four|a boundary',
  'runs:6': 'six runs|six|a six',
  'wide:0': 'a wide',
  'wicket:0': 'a wicket',
  'no-ball:0': 'a no-ball',
  'no-ball:4': 'a no-ball and four off the bat',
};
const patterns = {};
for (const [key, words] of Object.entries(types)) {
  const fact = '(?:' + words + ')';
  let grammar;
  if (key === 'wicket:0') {
    grammar = '({bowler} (dismisses|removes|gets) {batter}|{batter} (is out|falls) to {bowler}|(a )?wicket for {bowler}[,!.-]+ {batter} (is out|departs|goes))';
  } else if (!key.startsWith('runs')) {
    grammar = '(' + fact + ' (from|by) {bowler}|{bowler} (concedes|delivers|sends down|bowls) ' + fact + ')';
  } else {
    const ending = '(?: (?:off|against|from) {bowler})?';
    const verbs = key === 'runs:0' ? 'gets|takes|adds' : 'adds|collects|gets|takes|scores|picks up|earns|claims|hits|makes';
    grammar = '(?:{batter} (?:' + verbs + ') ' + fact + ending +
      '|' + fact + ' (?:for|to|from) {batter}' + ending +
      '|{bowler} concedes ' + fact + ' to {batter}|{bowler} to {batter}[,: -]+ ' + fact + ')';
  }
  patterns[key] = new RegExp('^' + grammar + '[.!]?$','i');
}
const normalize = text => text.toLowerCase().replace(/[.!]$/, '');
export function validTemplate(kind, line, saved = []) {
  return typeof line === 'string' && line.length <= 120 && !/[^a-zA-Z{} ,:!.-]/.test(line)
    && !/\{(?!batter\}|bowler\})/.test(line) && Boolean(patterns[kind]?.test(line))
    && !saved.some(old => normalize(old) === normalize(line));
}

export function templateRequest(kind, previous) {
  const extras = !kind.startsWith('runs:') && kind !== 'wicket:0';
  const forms = kind === 'wicket:0'
    ? '{bowler} dismisses {batter}. | {batter} falls to {bowler}. | Wicket for {bowler}, {batter} departs!'
    : extras ? 'FACT from {bowler}. | {bowler} concedes FACT. | {bowler} bowls FACT.'
      : '{batter} takes FACT. | FACT for {batter} off {bowler}. | {bowler} concedes FACT to {batter}. | {bowler} to {batter}, FACT.';
  return [
    'Write five different short cricket commentary templates for the given outcome. Replace FACT with one allowed phrase. Vary verbs and word order. Keep the literal lowercase slots. No other names, digits, shot details, fielding or match context. Avoid repeating previous lines.',
    { kind, phrases: types[kind], forms, previous: previous.slice(-4) },
    { type: 'object', required: ['lines'], properties: { lines: { type: 'array', minItems: 5, maxItems: 5, items: { type: 'string' } } } },
  ];
}

export function commentaryLibrary(db, generate, clock = Date.now) {
  const scope = 'templates-v1';
  const data = new Map(db.prepare('SELECT name, choice FROM ai_choices WHERE scope = ?').all(scope).map(r=>[r.name,JSON.parse(r.choice)]));
  const save = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO ai_choices VALUES (?, ?, ?)').run(scope, key, JSON.stringify(value));
    data.set(key,value);
  };
  const kinds = Object.keys(types);
  const recent = new Map();
  const linesFor = kind => data.get(kind) ?? [];
  return {
    line(ball) {
      if (ball.kind === 'no-ball' && ball.score.complete) return null;
      const key = ball.kind + ':' + ball.batRuns;
      const lines = linesFor(key);
      if (!lines.length) return null;
      const last = recent.get(key) ?? [];
      const available = lines.filter(line => !last.includes(line));
      const text = available[Math.floor(Math.random()*available.length)] ?? lines[0];
      recent.set(key, [text,...last].slice(0,Math.min(3,lines.length-1)));
      return text.replaceAll('{batter}',ball.batter).replaceAll('{bowler}',ball.bowler);
    },
    async refresh() {
      const now = clock();
      const state = data.get('last');
      if (!generate || (state && now - state.time < 1200000)) return;
      const start = state ? (kinds.indexOf(state.kind)+1)%kinds.length : 0;
      const order = [...kinds.slice(start),...kinds.slice(0,start)];
      const [kind] = order.sort((a,b)=>linesFor(a).length-linesFor(b).length);
      const saved = [...linesFor(kind)];
      if (saved.length >= 20) return;
      save('last',{time:now,kind});
      const result = await generate(...templateRequest(kind,saved));
      if (!Array.isArray(result?.lines)) return;
      for (const text of result.lines.slice(0,5)) {
        if (saved.length < 20 && validTemplate(kind,text,saved)) saved.push(text);
      }
      if (saved.length > linesFor(kind).length) save(kind,saved);
    },
  };
}
