const $ = (selector) => document.querySelector(selector);
const endpoint = '/api/matches/demo';
const state = {
  seq: 0, match: null, previousScore: null, balls: [], shown: 8, summary: null,
  messages: [], predictions: [], user: null, connectedOnce: false,
  token: sessionStorage.getItem('krikbuzz-session'), socket: null, retries: 0, online: false,
};
const teams = { MUM: 'Mumbai Mariners', BLR: 'Bengaluru Bolts' };
const dateformat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let predictionKey;
let leaderboardRevision = 0;
let reconnectTimer;
let authMode = 'login';
let submittingPrediction = false;
let networkStarted = false;
let generation = 0;
let cachedOffline = false;
let silenceTimer;
let lastMessageAt = 0;
function disconnect() {
  generation++;
  clearTimeout(silenceTimer);
  clearTimeout(reconnectTimer);
  const stale = state.socket;
  state.socket = null;
  networkStarted = false;
  stale?.close();
}
function checkSilence() {
  if (!networkStarted) return;
  const remaining = 8000 - (Date.now() - lastMessageAt);
  clearTimeout(silenceTimer);
  if (remaining > 0) silenceTimer = setTimeout(checkSilence, remaining);
  else {
    disconnect();
    retry();
  }
}
function touchConnection() {
  lastMessageAt = Date.now();
  checkSilence();
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function notice(selector, text, error = false) {
  const node = $(selector);
  node.textContent = text;
  node.dataset.error = error;
}

async function api(path, options = {}) {
  const headers = {};
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET', headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Error('Connection unavailable. Try again when you are online.');
  }
  const data = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'The request failed.'), { status: response.status });
  if (response.headers.get('X-Offline-Score')) data.cachedOffline = true;
  return data;
}

function post(path, body) { return api(path, { method: 'POST', body }); }

function setConnection(text, kind) {
  $('#connection').textContent = text;
  $('#connection').dataset.state = kind;
  state.online = kind === 'live';
  renderPrediction();
}

function chip(ball) {
  const extra = !ball.legal;
  const boundary = ball.batRuns === 4 || ball.batRuns === 6;
  const label = ball.wicket ? 'W' : ball.kind === 'wide' ? 'Wd' : ball.kind === 'no-ball' ? 'Nb' : String(ball.batRuns);
  const node = element('span', 'chip', label);
  node.dataset.kind = ball.wicket ? 'wicket' : extra ? 'extra' : boundary ? 'boundary' : 'runs';
  const runs = `${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}`;
  node.title = ball.wicket ? 'Wicket' : extra ? `${ball.kind}, ${runs} total` : runs;
  node.setAttribute('aria-label', node.title);
  return node;
}

function renderScore() {
  const score = state.match?.score;
  if (!score) return;
  const batting = score.battingTeam;
  const fielding = batting === 'MUM' ? 'BLR' : 'MUM';
  $('#bat-team').textContent = batting;
  $('#bat-name').textContent = teams[batting];
  $('#field-team').textContent = fielding;
  const other = state.previousScore;
  $('#field-name').textContent = score.target !== null && other?.game === score.game
    ? `${teams[fielding]} · ${other.runs}/${other.wickets}` : teams[fielding];
  for (const [selector, team] of [['#bat-emblem', batting], ['#field-emblem', fielding]]) {
    $(selector).className = `emblem ${team.toLowerCase()}`;
    $(selector).textContent = team[0];
  }
  $('#score').textContent = `${score.runs}/${score.wickets}`;
  $('#score').setAttribute('aria-label', `${score.runs} runs for ${score.wickets} wickets`);
  $('#overs').textContent = `${score.overs} overs${score.complete ? ' · Complete' : ''}`;
  $('#innings').textContent = `Game ${score.game} · Innings ${score.innings % 2 ? '1' : '2'}`;
  $('#run-rate').textContent = score.runRate.toFixed(2);
  const target = $('#target');
  target.hidden = score.target === null;
  const needed = score.target - score.runs;
  target.textContent = score.complete
    ? needed <= 0 ? `· ${batting} won` : needed === 1 ? '· Game tied' : `· ${fielding} won`
    : `· Target ${score.target} · ${needed} needed`;
  const recent = state.balls.filter(ball => ball.innings === score.innings).slice(-6);
  $('#recent-balls').replaceChildren(...recent.map(chip));
}

function renderFeed() {
  const items = state.balls.slice(-state.shown).reverse().map(ball => {
    const row = element('li', 'feed-row');
    const number = element('span', 'ball-number', ball.ball);
    const content = element('div', 'feed-text');
    const heading = element('strong', '', `${ball.bowler} to ${ball.batter}`);
    const detail = element('small', '', ball.commentary);
    content.append(heading, detail);
    if (ball.overResult) content.append(element('small', '', `End of over ${ball.over}: ${ball.overResult.runs} runs${ball.score.complete ? ' · Innings complete' : ''}`));
    row.append(number, chip(ball), content);
    return row;
  });
  $('#feed').replaceChildren(...(items.length ? items : [element('li', 'empty', 'Waiting for the first delivery…')]));
  $('#more-balls').hidden = state.shown >= state.balls.length;
}

function renderSummary() {
  const summary = $('#summary');
  summary.hidden = !state.summary;
  if (!state.summary) return;
  const title = element('strong', '', `Innings highlights · Game ${Math.ceil(state.summary.innings / 2)}`);
  const list = element('ul');
  list.append(...state.summary.highlights.map(text => element('li', '', text)));
  summary.replaceChildren(title, list);
}

function renderPrediction() {
  const target = state.match?.prediction;
  const key = target ? `${target.innings}:${target.over}` : '';
  const selected = state.predictions.find(pick => `${pick.innings}:${pick.over}` === key);
  const latestScored = state.predictions.find(pick => Number.isInteger(pick.points) || pick.void);
  if (key !== predictionKey) {
    $('#prediction-form').reset();
    predictionKey = key;
    notice('#prediction-status', '');
  }
  if (target) $('#prediction-next').textContent = `Game ${Math.ceil(target.innings / 2)} · Innings ${target.innings % 2 ? '1' : '2'} · Over ${target.over}`;
  for (const input of $('#buckets').querySelectorAll('input')) {
    if (selected) input.checked = input.value === selected.bucket;
  }
  $('#buckets').disabled = !state.online || !target || Boolean(selected) || submittingPrediction;
  const button = $('#prediction-submit');
  button.disabled = $('#buckets').disabled;
  button.type = state.user ? 'submit' : 'button';
  button.textContent = submittingPrediction ? 'Saving…' : selected ? 'Prediction locked' : state.user ? 'Lock prediction' : 'Sign in to predict';
  if (selected) notice('#prediction-status', `Your pick is ${selected.bucket} runs.`);
  else if (latestScored && !$('#prediction-status').textContent) {
    notice('#prediction-status', latestScored.void ? 'Your last pick was void because that over did not start.' : `Your last settled pick earned ${latestScored.points} points.`);
  }
}

function setLeaderboard(entries) {
  if (!entries.length) {
    $('#leaderboard').replaceChildren(element('li', 'empty', 'The first scores appear after a predicted over ends.'));
    return;
  }
  $('#leaderboard').replaceChildren(...entries.map(entry => {
    const item = element('li');
    item.append(element('span', 'chip', entry.rank), element('span', 'player', entry.name), element('strong', 'points', `${entry.points} pts`));
    return item;
  }));
}

function addMessages(messages) {
  const byId = new Map(state.messages.map(message => [message.id, message]));
  for (const message of messages) byId.set(message.id, message);
  state.messages = [...byId.values()].sort((a, b) => a.id - b.id).slice(-50);
  const list = $('#chat-list');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 50;
  $('#chat-items').replaceChildren(...(state.messages.length ? state.messages.map(message => {
    const li = element('li');
    const time = element('time', '', dateformat.format(message.timestamp));
    time.dateTime = new Date(message.timestamp).toISOString();
    li.append(element('strong', '', message.name), time, element('p', '', message.text));
    return li;
  }) : [element('li', 'empty', 'No messages yet. Start the conversation.')]));
  if (atBottom) list.scrollTop = list.scrollHeight;
}

async function loadPredictions() {
  if (!state.token) return;
  const token = state.token;
  try {
    const { predictions } = await api(`${endpoint}/predictions`);
    if (token !== state.token) return;
    for (const prediction of state.predictions) {
      if (!predictions.some(pick => pick.innings === prediction.innings && pick.over === prediction.over)) {
        if (prediction.points === null) predictions.push(prediction);
      }
    }
    state.predictions = predictions;
    renderPrediction();
  } catch (error) {
    if (error.status === 401 && token === state.token) setUser(null);
  }
}

function setUser(user, token = state.token) {
  state.user = user;
  state.token = user ? token : null;
  state.predictions = [];
  if (state.token) sessionStorage.setItem('krikbuzz-session', state.token);
  else sessionStorage.removeItem('krikbuzz-session');
  $('#account').textContent = user ? user.name : 'Sign in';
  $('#chat-form').hidden = !user;
  $('[data-signin]').hidden = Boolean(user);
  notice('#prediction-status', '');
  renderPrediction();
  if (user) loadPredictions();
}

async function refreshEnrichment() {
  try {
    const { balls, summary } = await api(`${endpoint}/snapshot`);
    const aiLines = new Map(balls.filter(ball => ball.ai).map(ball => [ball.seq, ball.commentary]));
    for (const ball of state.balls) {
      if (aiLines.has(ball.seq)) {
        ball.ai = true;
        ball.commentary = aiLines.get(ball.seq);
      }
    }
    if (summary && (!state.summary || summary.innings >= state.summary.innings)) state.summary = summary;
    scheduleRender();
    cacheScorecard();
  } catch { /* The last known scoreboard is still available. */ }
}

async function refreshRoom() {
  const revision = leaderboardRevision;
  await Promise.allSettled([
    api(`${endpoint}/chat`).then(({ messages }) => addMessages(messages)).catch(error => notice('#chat-status', error.message, true)),
    api(`${endpoint}/leaderboard`).then(({ leaderboard }) => {
      if (leaderboardRevision === revision) setLeaderboard(leaderboard);
    }).catch(error => {
      if (leaderboardRevision === revision) $('#leaderboard').replaceChildren(element('li', 'empty', error.message));
    }),
    loadPredictions(),
  ]);
}

let scheduledRender = false;
function scheduleRender() {
  if (scheduledRender) return;
  scheduledRender = true;
  requestAnimationFrame(() => {
    scheduledRender = false;
    renderScore();
    renderFeed();
    renderSummary();
    renderPrediction();
  });
}

function cacheScorecard() {
  navigator.serviceWorker?.controller?.postMessage({
    type: 'scorecard',
    snapshot: { match: { ...state.match, seq: state.seq }, balls: state.balls.slice(-48), previousScore: state.previousScore, summary: state.summary },
  });
}

function applyEvent(event, socket) {
  if (event.type === 'ball') {
    if (event.seq <= state.seq) return;
    if (event.seq !== state.seq + 1) {
      socket.close();
      return;
    }
    if (state.match.score.innings !== event.score.innings) state.previousScore = state.match.score;
    state.seq = event.seq;
    state.match.score = event.score;
    state.match.prediction = event.prediction;
    if (state.balls.length >= 120) state.balls.shift();
    state.balls.push(event);
    if (event.overResult && state.online) loadPredictions();
    if (state.online) cacheScorecard();
    scheduleRender();
  } else if (event.type === 'ready') {
    state.retries = 0;
    cachedOffline = false;
    setConnection('Live', 'live');
    notice('#match-error', '');
    $('#match-error').hidden = true;
    refreshRoom();
    if (state.connectedOnce) refreshEnrichment();
    state.connectedOnce = true;
    cacheScorecard();
  } else if (event.type === 'commentary') {
    const ball = state.balls.find(item => item.seq === event.seq);
    if (ball) {
      ball.commentary = event.commentary;
      ball.ai = true;
      scheduleRender();
    }
  } else if (event.type === 'chat') {
    addMessages([event.message]);
  } else if (event.type === 'leaderboard') {
    leaderboardRevision += 1;
    setLeaderboard(event.leaderboard);
  } else if (event.type === 'summary') {
    state.summary = event;
    renderSummary();
    cacheScorecard();
  }
}

function retry() {
  clearTimeout(reconnectTimer);
  const delay = Math.min(12_000, 600 * 2 ** Math.min(state.retries, 5));
  state.retries += 1;
  setConnection(navigator.onLine && !cachedOffline ? 'Reconnecting' : 'Offline', 'waiting');
  reconnectTimer = setTimeout(connect, delay);
}

async function snapshot(attempt) {
  const { match, balls, previousScore, summary, cachedOffline: offline } = await api(`${endpoint}/snapshot`);
  if (attempt !== generation) return;
  cachedOffline = Boolean(offline);
  if (cachedOffline) setConnection('Offline', 'waiting');
  Object.assign(state, { match, balls, previousScore, summary, seq: match.seq });
  scheduleRender();
}

async function connect() {
  if (networkStarted) return;
  clearTimeout(reconnectTimer);
  const attempt = ++generation;
  networkStarted = true;
  touchConnection();
  try {
    if (!state.match) await snapshot(attempt);
    if (attempt !== generation) return;
    if (!navigator.onLine) {
      disconnect();
      setConnection('Offline', 'waiting');
      return;
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/ws?matchId=demo&since=${state.seq}`);
    state.socket = socket;
    socket.addEventListener('message', event => {
      if (socket !== state.socket) return;
      touchConnection();
      try { applyEvent(JSON.parse(event.data), socket); } catch { socket.close(); }
    });
    socket.addEventListener('close', async () => {
      if (socket !== state.socket) return;
      clearTimeout(silenceTimer);
      state.socket = null;
      networkStarted = false;
      retry();
      if (state.retries >= 3 && navigator.onLine) {
        try {
          const { matches } = await api('/api/matches');
          if (attempt === generation && matches[0]?.seq < state.seq) state.match = null;
        } catch { /* retry the original cursor */ }
      }
    });
    socket.addEventListener('error', () => socket.close());
  } catch (error) {
    if (attempt !== generation) return;
    disconnect();
    $('#match-error').hidden = false;
    notice('#match-error', error.message, true);
    retry();
  }
}

function openAuth() {
  if (!$('#auth-dialog').open) $('#auth-dialog').showModal();
}

function showAuthMode(mode) {
  authMode = mode;
  const signup = mode === 'signup';
  $('#auth-title').textContent = signup ? 'Create an account' : 'Sign in';
  $('#auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  $('#auth-toggle').textContent = signup ? 'Already have an account? Sign in' : 'Create an account';
  $('#name-label').hidden = !signup;
  const input = $('#name-label input');
  input.disabled = !signup;
  input.required = signup;
  $('#auth-form [name=password]').autocomplete = signup ? 'new-password' : 'current-password';
  notice('#auth-status', '');
}

$('#account').addEventListener('click', () => {
  if (!state.user) return openAuth();
  $('#account-email').textContent = state.user.email;
  $('#signout-dialog').showModal();
});
$('#auth-close').addEventListener('click', () => $('#auth-dialog').close());
$('#signout-close').addEventListener('click', () => $('#signout-dialog').close());
$('[data-signin]').addEventListener('click', openAuth);
$('#prediction-submit').addEventListener('click', () => { if (!state.user) openAuth(); });
$('#auth-toggle').addEventListener('click', () => showAuthMode(authMode === 'login' ? 'signup' : 'login'));
$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#auth-submit');
  button.disabled = true;
  notice('#auth-status', 'Please wait…');
  try {
    const { user, token } = await post(`/api/auth/${authMode}`, Object.fromEntries(new FormData(event.currentTarget)));
    setUser(user, token);
    $('#auth-dialog').close();
    $('#auth-form').reset();
    showAuthMode('login');
  } catch (error) {
    notice('#auth-status', error.message, true);
  } finally {
    button.disabled = false;
  }
});
$('#signout').addEventListener('click', async () => {
  const button = $('#signout');
  button.disabled = true;
  notice('#signout-status', '');
  try {
    await post('/api/auth/logout');
    setUser(null);
    $('#signout-dialog').close();
  } catch (error) {
    if (error.status === 401) {
      setUser(null);
      $('#signout-dialog').close();
    } else notice('#signout-status', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('#prediction-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!state.user) return openAuth();
  const form = event.currentTarget;
  const bucket = new FormData(form).get('bucket');
  const target = state.match.prediction;
  submittingPrediction = true;
  renderPrediction();
  notice('#prediction-status', '');
  try {
    const { prediction } = await post(`${endpoint}/predictions`, { ...target, bucket });
    state.predictions.unshift({ ...prediction, points: null });
    if (`${target.innings}:${target.over}` !== predictionKey) notice('#prediction-status', 'Your pick was saved for the previous over.');
  } catch (error) {
    notice('#prediction-status', error.message, true);
    if (error.status === 409) loadPredictions();
    if (error.status === 401) openAuth();
  } finally {
    submittingPrediction = false;
    renderPrediction();
  }
});

$('#chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return notice('#chat-status', 'Enter a message.', true);
  button.disabled = true;
  notice('#chat-status', 'Checking message…');
  try {
    const { message } = await post(`${endpoint}/chat`, { text });
    addMessages([message]);
    if (input.value.trim() === text) input.value = '';
    notice('#chat-status', '');
  } catch (error) {
    notice('#chat-status', error.message, true);
    if (error.status === 401) openAuth();
  } finally {
    button.disabled = false;
  }
});

$('#ask-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  notice('#answer', 'Checking the scorecard…');
  try {
    const { answer } = await post(`${endpoint}/ask`, { question: $('#question').value });
    notice('#answer', answer);
  } catch (error) {
    notice('#answer', error.message, true);
  } finally {
    button.disabled = false;
  }
});
for (const button of document.querySelectorAll('[data-question]')) {
  button.addEventListener('click', () => {
    $('#question').value = button.dataset.question;
    $('#ask-form').requestSubmit();
  });
}
$('#more-balls').addEventListener('click', () => {
  state.shown += 8;
  renderFeed();
});
window.addEventListener('offline', () => {
  disconnect();
  setConnection('Offline', 'waiting');
});
window.addEventListener('online', () => {
  disconnect();
  setConnection('Reconnecting', 'waiting');
  connect();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkSilence();
});
$('#chat-form').hidden = true;
if (state.token) {
  api('/api/auth/me').then(({ user }) => setUser(user)).catch(error => {
    if (error.status === 401) setUser(null);
  });
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
connect();
