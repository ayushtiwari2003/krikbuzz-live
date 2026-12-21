'use strict';
/* Krikbuzz Live — Express + ws + SQLite (node:sqlite, no native deps).
   Contract: see README.md. Demo match id "demo" is always live. */
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me-in-production';
const BALL_MS = Number(process.env.BALL_MS || 2500); // <= 3000 per spec
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'krikbuzz.db');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@123';
const MAX_OVERS = 20;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, pass TEXT, role TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS balls(seq INTEGER PRIMARY KEY, match_id TEXT, cycle INTEGER, innings INTEGER, over_no INTEGER, ball_in_over INTEGER, legal INTEGER, runs INTEGER, extra TEXT, wicket INTEGER, batter TEXT, bowler TEXT, team TEXT, score INTEGER, wickets INTEGER, legal_balls INTEGER, commentary TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS predictions(id INTEGER PRIMARY KEY, match_id TEXT, cycle INTEGER, innings INTEGER, over_no INTEGER, bucket TEXT, user_id INTEGER, points INTEGER, scored INTEGER DEFAULT 0, UNIQUE(match_id,cycle,innings,over_no,user_id));
CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, match_id TEXT, user_id INTEGER, name TEXT, text TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
`);

/* ---------- auth helpers (HS256 JWT + scrypt, no extra deps) ---------- */
const b64u = b => Buffer.from(b).toString('base64url');
function signToken(u) {
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ sub: u.id, email: u.email, name: u.name, role: u.role, exp: Math.floor(Date.now() / 1000) + 7 * 86400 }));
  const s = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
function verifyToken(t) {
  try {
    const [h, p, s] = String(t).split('.');
    const expect = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expect))) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch { return null; }
}
function hashPass(pw) { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPass(pw, stored) { const [salt, h] = stored.split(':'); return crypto.timingSafeEqual(Buffer.from(crypto.scryptSync(pw, salt, 64).toString('hex')), Buffer.from(h)); }
const pubUser = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });
function auth(req, res, next) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  const payload = m && verifyToken(m[1]);
  if (!payload) return res.status(401).json({ error: 'unauthorized' });
  req.user = { id: payload.sub, email: payload.email, name: payload.name, role: payload.role };
  next();
}
function adminOnly(req, res, next) { if (req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' }); next(); }

// seed admin (documented in README; override via env in production)
if (!db.prepare('SELECT id FROM users WHERE email=?').get(ADMIN_EMAIL)) {
  db.prepare('INSERT INTO users(email,name,pass,role,created) VALUES(?,?,?,?,?)')
    .run(ADMIN_EMAIL, 'Admin', hashPass(ADMIN_PASSWORD), 'admin', Date.now());
}

/* ---------- match engine ---------- */
const TEAMS = [
  { name: 'India', players: ['Rohit Sharma','Shubman Gill','Virat Kohli','Shreyas Iyer','KL Rahul','Hardik Pandya','Ravindra Jadeja','Axar Patel','Kuldeep Yadav','Jasprit Bumrah','Mohammed Siraj'] },
  { name: 'Australia', players: ['Travis Head','David Warner','Steve Smith','Marnus Labuschagne','Glenn Maxwell','Marcus Stoinis','Alex Carey','Pat Cummins','Mitchell Starc','Adam Zampa','Josh Hazlewood'] },
];
let state;
function freshInnings(cycle, innings) {
  const batting = TEAMS[(cycle + innings) % 2 === 1 ? 0 : 1] && (innings === 1 ? TEAMS[0] : TEAMS[1]);
  const bowling = innings === 1 ? TEAMS[1] : TEAMS[0];
  return { cycle, innings, batting: batting.name, bowling: bowling.name, score: 0, wickets: 0, legalBalls: 0,
    strikerIdx: 0, nonStrikerIdx: 1, nextIdx: 2, bowlerIdx: 10, target: null, finished: false, summary: null };
}
function loadState() {
  const row = db.prepare("SELECT v FROM meta WHERE k='state'").get();
  if (row) { try { return JSON.parse(row.v); } catch {} }
  return { ...freshInnings(1, 1), seq: (db.prepare('SELECT COALESCE(MAX(seq),0) m FROM balls').get().m) };
}
state = loadState();
function saveState() { db.prepare("INSERT INTO meta(k,v) VALUES('state',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(state)); }
const currentOver = () => Math.min(MAX_OVERS, Math.floor(state.legalBalls / 6) + 1); // 1-based over in progress / next
const ballsInOver = () => state.legalBalls % 6;
const oversText = lb => `${Math.floor(lb / 6)}.${lb % 6}`;
const runRate = () => state.legalBalls ? +(state.score / (state.legalBalls / 6)).toFixed(2) : 0;

function commentaryFor(b) {
  // Grounded: generated ONLY from this ball's data. Template = instant, never blocks feed.
  const overBall = `${b.over - 1}.${b.ballInOver}`;
  if (b.wicket) return `${overBall} ${b.bowler} strikes! ${b.batter} is OUT. ${b.team} ${b.score}/${b.wickets}.`;
  if (b.extra === 'wide') return `${overBall} ${b.bowler} strays wide, extra run. ${b.team} ${b.score}/${b.wickets}.`;
  if (b.extra === 'noball') return `${overBall} No-ball from ${b.bowler}, free hit coming. ${b.team} ${b.score}/${b.wickets}.`;
  if (b.runs === 6) return `${overBall} SIX! ${b.batter} launches ${b.bowler} into the stands. ${b.team} ${b.score}/${b.wickets}.`;
  if (b.runs === 4) return `${overBall} FOUR! ${b.batter} finds the boundary off ${b.bowler}. ${b.team} ${b.score}/${b.wickets}.`;
  if (b.runs === 0) return `${overBall} Dot ball. ${b.bowler} beats ${b.batter}, pressure builds. ${b.team} ${b.score}/${b.wickets}.`;
  return `${overBall} ${b.batter} takes ${b.runs} off ${b.bowler}. ${b.team} ${b.score}/${b.wickets}.`;
}

const clients = new Set(); // {ws, matchId}
function broadcast(matchId, obj) {
  const msg = JSON.stringify(obj);
  for (const c of clients) if (c.matchId === matchId && c.ws.readyState === 1) { try { c.ws.send(msg); } catch {} }
}

function scorePredictions(cycle, innings, overNo) {
  const rows = db.prepare('SELECT COALESCE(SUM(runs),0) total FROM balls WHERE match_id=? AND cycle=? AND innings=? AND over_no=?')
    .get('demo', cycle, innings, overNo);
  const total = rows.total;
  const actual = total <= 5 ? '0-5' : total <= 10 ? '6-10' : '11+';
  const order = ['0-5', '6-10', '11+'];
  const preds = db.prepare('SELECT * FROM predictions WHERE match_id=? AND cycle=? AND innings=? AND over_no=? AND scored=0').all('demo', cycle, innings, overNo);
  for (const p of preds) {
    const diff = Math.abs(order.indexOf(p.bucket) - order.indexOf(actual));
    const points = diff === 0 ? 10 : diff === 1 ? 3 : 0;
    db.prepare('UPDATE predictions SET points=?, scored=1 WHERE id=?').run(points, p.id);
  }
  if (preds.length) broadcast('demo', { type: 'leaderboard', leaderboard: leaderboard() });
  return { total, actual };
}

function inningsSummary(cycle, innings) {
  const balls = db.prepare('SELECT * FROM balls WHERE match_id=? AND cycle=? AND innings=? ORDER BY seq').all('demo', cycle, innings);
  const byBatter = {}, byBowler = {};
  let sixes = 0, fours = 0, bestOver = { over: 0, runs: -1 }; const overRuns = {};
  for (const b of balls) {
    byBatter[b.batter] = (byBatter[b.batter] || 0) + (b.extra ? 0 : b.runs);
    if (b.wicket) byBowler[b.bowler] = (byBowler[b.bowler] || 0) + 1;
    if (b.runs === 6 && !b.extra) sixes++; if (b.runs === 4 && !b.extra) fours++;
    overRuns[b.over_no] = (overRuns[b.over_no] || 0) + b.runs;
  }
  for (const [o, r] of Object.entries(overRuns)) if (r > bestOver.runs) bestOver = { over: +o, runs: r };
  const top = Object.entries(byBatter).sort((a, b) => b[1] - a[1])[0] || ['-', 0];
  const topBowler = Object.entries(byBowler).sort((a, b) => b[1] - a[1])[0] || ['-', 0];
  return { highlights: [
    `Top scorer: ${top[0]} with ${top[1]} runs.`,
    `Best bowler: ${topBowler[0]} with ${topBowler[1]} wicket(s); ${fours} fours and ${sixes} sixes in the innings.`,
    `Biggest over: over ${bestOver.over} went for ${bestOver.runs} runs.`,
  ]};
}

function generateBall() {
  if (state.finished) return null;
  const battingTeam = TEAMS.find(t => t.name === state.batting);
  const bowlingTeam = TEAMS.find(t => t.name === state.bowling);
  const batter = battingTeam.players[state.strikerIdx];
  const bowler = bowlingTeam.players[state.bowlerIdx];
  const roll = Math.random();
  let runs = 0, extra = null, wicket = 0, legal = 1;
  if (roll < 0.03) { extra = 'wide'; runs = 1; legal = 0; }
  else if (roll < 0.05) { extra = 'noball'; runs = 1; legal = 0; }
  else if (roll < 0.10) { wicket = 1; runs = 0; }
  else if (roll < 0.38) runs = 0;
  else if (roll < 0.68) runs = 1;
  else if (roll < 0.80) runs = 2;
  else if (roll < 0.83) runs = 3;
  else if (roll < 0.93) runs = 4;
  else runs = 6;

  const overNo = currentOver();
  const ballInOver = ballsInOver() + 1;
  state.score += runs;
  if (wicket) state.wickets++;
  if (legal) state.legalBalls++;
  state.seq++;

  const ball = { type: 'ball', seq: state.seq, matchId: 'demo', cycle: state.cycle, innings: state.innings,
    over: overNo, ballInOver, legal: !!legal, runs, extra, wicket: !!wicket, batter, bowler, team: state.batting,
    score: state.score, wickets: state.wickets, legalBalls: state.legalBalls, overs: oversText(state.legalBalls),
    runRate: runRate(), target: state.target, ts: Date.now() };
  ball.commentary = commentaryFor(ball);
  db.prepare(`INSERT INTO balls(seq,match_id,cycle,innings,over_no,ball_in_over,legal,runs,extra,wicket,batter,bowler,team,score,wickets,legal_balls,commentary,ts)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(ball.seq, 'demo', ball.cycle, ball.innings, overNo, ballInOver, legal, runs, extra, wicket, batter, bowler, ball.team, ball.score, ball.wickets, state.legalBalls, ball.commentary, ball.ts);

  // strike rotation / new batter
  if (wicket && state.wickets < 10) { state.strikerIdx = state.nextIdx++; }
  else if (!extra && runs % 2 === 1) { [state.strikerIdx, state.nonStrikerIdx] = [state.nonStrikerIdx, state.strikerIdx]; }

  const overComplete = legal && state.legalBalls % 6 === 0;
  if (overComplete) {
    [state.strikerIdx, state.nonStrikerIdx] = [state.nonStrikerIdx, state.strikerIdx];
    state.bowlerIdx = state.bowlerIdx <= 6 ? 10 : state.bowlerIdx - 1; // rotate bowlers 10..6
    scorePredictions(state.cycle, state.innings, overNo);
  }

  const inningsDone = state.wickets >= 10 || state.legalBalls >= MAX_OVERS * 6 ||
    (state.innings === 2 && state.target && state.score >= state.target);
  saveState();
  broadcast('demo', ball);
  broadcast('demo', { type: 'score', match: matchView() });

  if (inningsDone) {
    const summary = inningsSummary(state.cycle, state.innings);
    broadcast('demo', { type: 'innings_end', innings: state.innings, cycle: state.cycle, summary });
    if (state.innings === 1) {
      const target = state.score + 1;
      state = { ...freshInnings(state.cycle, 2), seq: state.seq, target };
    } else {
      state = { ...freshInnings(state.cycle + 1, 1), seq: state.seq }; // loop forever
    }
    saveState();
    broadcast('demo', { type: 'score', match: matchView() });
  }
  return ball;
}

function matchView() {
  return { id: 'demo', title: 'India vs Australia — Krikbuzz Live Demo', teams: TEAMS.map(t => t.name),
    status: 'live', cycle: state.cycle, innings: state.innings, batting: state.batting, bowling: state.bowling,
    score: state.score, wickets: state.wickets, overs: oversText(state.legalBalls), legalBalls: state.legalBalls,
    runRate: runRate(), target: state.target, currentOver: currentOver(), ballsInCurrentOver: ballsInOver(),
    nextPredictionOver: ballsInOver() === 0 ? currentOver() : currentOver() + 1, lastSeq: state.seq, maxOvers: MAX_OVERS };
}
function leaderboard() {
  return db.prepare(`SELECT u.id userId, u.name, COALESCE(SUM(p.points),0) points, COUNT(p.id) predictions
    FROM predictions p JOIN users u ON u.id=p.user_id WHERE p.match_id='demo'
    GROUP BY u.id ORDER BY points DESC, predictions ASC LIMIT 50`).all()
    .map(r => ({ userId: r.userId, name: r.name, points: r.points, predictions: r.predictions }));
}
function ballRow(r) {
  return { type: 'ball', seq: r.seq, matchId: r.match_id, cycle: r.cycle, innings: r.innings, over: r.over_no,
    ballInOver: r.ball_in_over, legal: !!r.legal, runs: r.runs, extra: r.extra, wicket: !!r.wicket,
    batter: r.batter, bowler: r.bowler, team: r.team, score: r.score, wickets: r.wickets,
    legalBalls: r.legal_balls, overs: oversText(r.legal_balls), commentary: r.commentary, ts: r.ts };
}

/* ---------- app ---------- */
const app = express();
app.use(express.json({ limit: '64kb' }));
app.use((req, res, next) => { res.set('Access-Control-Allow-Origin', '*'); res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization'); res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); if (req.method === 'OPTIONS') return res.sendStatus(204); next(); });
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) return res.status(400).json({ error: 'email, password, name required' });
  if (String(password).length < 6) return res.status(400).json({ error: 'password must be at least 6 characters' });
  const em = String(email).toLowerCase();
  if (db.prepare('SELECT id FROM users WHERE email=?').get(em)) return res.status(409).json({ error: 'email already registered' });
  const info = db.prepare('INSERT INTO users(email,name,pass,role,created) VALUES(?,?,?,?,?)')
    .run(em, String(name), hashPass(String(password)), 'fan', Date.now()); // role always fan on signup
  const user = { id: Number(info.lastInsertRowid), email: em, name: String(name), role: 'fan' };
  res.status(201).json({ token: signToken(user), user });
});
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = email && db.prepare('SELECT * FROM users WHERE email=?').get(String(email).toLowerCase());
  if (!u || !password || !checkPass(String(password), u.pass)) return res.status(401).json({ error: 'invalid credentials' });
  res.json({ token: signToken(u), user: pubUser(u) });
});
app.get('/api/auth/me', auth, (req, res) => res.json({ user: req.user }));

app.get('/api/matches', (req, res) => res.json({ matches: [matchView()] }));
app.get('/api/matches/:id', (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  res.json({ match: matchView() });
});
app.get('/api/matches/:id/balls', (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  const since = Number(req.query.since || 0);
  const rows = db.prepare('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq ASC LIMIT 5000').all('demo', since);
  res.json({ balls: rows.map(ballRow) });
});
app.post('/api/matches/:id/simulate', auth, adminOnly, (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  const ball = generateBall();
  res.json({ ok: true, ball, match: matchView() });
});

const BUCKETS = ['0-5', '6-10', '11+'];
app.post('/api/matches/:id/predictions', auth, (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  let { innings, over, bucket } = req.body || {};
  innings = Number(innings); over = Number(over);
  if ([0, 1, 2].includes(bucket)) bucket = BUCKETS[bucket];
  if (!BUCKETS.includes(bucket)) return res.status(400).json({ error: 'bucket must be 0-5, 6-10 or 11+' });
  if (!Number.isInteger(innings) || !Number.isInteger(over) || over < 1 || over > MAX_OVERS)
    return res.status(400).json({ error: 'valid innings and over required' });
  // Locking: an over is locked once it has started.
  const started = innings < state.innings || (innings === state.innings &&
    (over < currentOver() || (over === currentOver() && ballsInOver() > 0)));
  if (innings !== state.innings && innings !== state.innings + 1) return res.status(400).json({ error: 'innings not open for predictions' });
  if (started) return res.status(409).json({ error: 'predictions locked for this over' });
  try {
    const cycle = innings === state.innings ? state.cycle : state.cycle; // next innings same cycle
    const info = db.prepare('INSERT INTO predictions(match_id,cycle,innings,over_no,bucket,user_id) VALUES(?,?,?,?,?,?)')
      .run('demo', cycle, innings, over, bucket, req.user.id);
    res.status(201).json({ prediction: { id: Number(info.lastInsertRowid), matchId: 'demo', innings, over, bucket, userId: req.user.id, points: null } });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ error: 'already predicted for this over' });
    throw e;
  }
});
app.get('/api/matches/:id/leaderboard', (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  res.json({ leaderboard: leaderboard() });
});

/* chat: rate limit 5 / 10s per user + moderation (blocklist; swap in LLM if key set) */
const ABUSE = ['fuck','shit','bitch','bastard','asshole','idiot','stupid','hate you','kill you','mc','bc','chutiya','madarchod','bhenchod','gaandu','randi'];
const chatTimes = new Map();
function moderate(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ') + ' ';
  return ABUSE.some(w => t.includes(' ' + w + ' ') || t.includes(w));
}
app.get('/api/matches/:id/chat', (req, res) => {
  const rows = db.prepare('SELECT * FROM chats WHERE match_id=? ORDER BY id DESC LIMIT 100').all('demo').reverse();
  res.json({ messages: rows.map(r => ({ id: r.id, name: r.name, text: r.text, ts: r.ts })) });
});
app.post('/api/matches/:id/chat', auth, (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  if (text.length > 500) return res.status(400).json({ error: 'text too long' });
  const now = Date.now();
  const times = (chatTimes.get(req.user.id) || []).filter(t => now - t < 10000);
  if (times.length >= 5) return res.status(429).json({ error: 'rate limit: 5 messages per 10 seconds' });
  if (moderate(text)) return res.status(422).json({ error: 'message blocked by moderation' });
  times.push(now); chatTimes.set(req.user.id, times);
  const info = db.prepare('INSERT INTO chats(match_id,user_id,name,text,ts) VALUES(?,?,?,?,?)')
    .run('demo', req.user.id, req.user.name, text, now);
  const message = { type: 'chat', id: Number(info.lastInsertRowid), matchId: 'demo', name: req.user.name, text, ts: now };
  broadcast('demo', message);
  res.status(201).json({ message });
});

/* Ask the match — grounded in stored balls only; refuses what data can't answer. */
app.post('/api/matches/:id/ask', (req, res) => {
  if (req.params.id !== 'demo') return res.status(404).json({ error: 'match not found' });
  const q = String((req.body || {}).question || '').toLowerCase();
  if (!q.trim()) return res.status(400).json({ error: 'question required' });
  const balls = db.prepare('SELECT * FROM balls WHERE match_id=? AND cycle=? AND innings=? ORDER BY seq').all('demo', state.cycle, state.innings);
  const byBatter = {}, byBowler = {};
  for (const b of balls) {
    byBatter[b.batter] = (byBatter[b.batter] || 0) + (b.extra ? 0 : b.runs);
    if (b.wicket) byBowler[b.bowler] = (byBowler[b.bowler] || 0) + 1;
  }
  const topBatter = Object.entries(byBatter).sort((a, b) => b[1] - a[1])[0];
  const topBowler = Object.entries(byBowler).sort((a, b) => b[1] - a[1])[0];
  const last = balls[balls.length - 1];
  let answer = null;
  if (/top scorer|highest scorer|most runs|who.*scored/.test(q))
    answer = topBatter ? `Top scorer this innings is ${topBatter[0]} with ${topBatter[1]} runs.` : 'No balls bowled yet this innings.';
  else if (/top bowler|most wickets|who.*wicket/.test(q))
    answer = topBowler ? `${topBowler[0]} has the most wickets this innings: ${topBowler[1]}.` : 'No wickets have fallen yet this innings.';
  else if (/score|total/.test(q))
    answer = `${state.batting} are ${state.score}/${state.wickets} after ${oversText(state.legalBalls)} overs in innings ${state.innings}.`;
  else if (/run rate/.test(q)) answer = `Current run rate is ${runRate()} runs per over.`;
  else if (/target|need|chase/.test(q))
    answer = state.target ? `${state.batting} need ${Math.max(0, state.target - state.score)} more runs to win (target ${state.target}).`
      : 'There is no target yet; this is the first innings.';
  else if (/last ball|previous ball|just happened/.test(q))
    answer = last ? last.commentary : 'No balls bowled yet this innings.';
  else if (/wickets|out/.test(q)) answer = `${state.wickets} wicket(s) down for ${state.batting}.`;
  else if (/overs|how many balls/.test(q)) answer = `${oversText(state.legalBalls)} overs bowled (${state.legalBalls} legal balls) in innings ${state.innings}.`;
  else if (/who is batting|batting team/.test(q)) answer = `${state.batting} are batting; ${state.bowling} are bowling.`;
  else if (/leaderboard|prediction/.test(q)) {
    const lb = leaderboard();
    answer = lb.length ? `Prediction leader is ${lb[0].name} with ${lb[0].points} points.` : 'No predictions scored yet.';
  }
  if (!answer) answer = "I can't answer that from the stored match data. Try asking about the score, top scorer, wickets, run rate, target or last ball.";
  res.json({ answer });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

/* ---------- WebSocket: replay missed balls (seq > since) in order, then live ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const since = Number(url.searchParams.get('since') || 0);
    const client = { ws, matchId };
    // Replay BEFORE joining live set ordering: register first, then send replay
    // synchronously so no live ball can interleave ahead of missed balls.
    clients.add(client);
    const missed = db.prepare('SELECT * FROM balls WHERE match_id=? AND seq>? ORDER BY seq ASC').all(matchId, since);
    for (const r of missed) { try { ws.send(JSON.stringify(ballRow(r))); } catch {} }
    try { ws.send(JSON.stringify({ type: 'score', match: matchView() })); } catch {}
    ws.on('close', () => clients.delete(client));
    ws.on('error', () => clients.delete(client));
  });
});

let timer = null;
function startSimulator() { if (!timer && BALL_MS > 0) timer = setInterval(() => { try { generateBall(); } catch (e) { console.error(e); } }, BALL_MS); }
if (require.main === module) {
  server.listen(PORT, () => { console.log(`Krikbuzz Live on http://localhost:${PORT} (ball every ${BALL_MS}ms)`); startSimulator(); });
}
module.exports = { app, server, db, generateBall, startSimulator, matchView, _state: () => state };
