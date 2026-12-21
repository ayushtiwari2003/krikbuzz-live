# Krikbuzz Live 🏏

Real-time cricket match centre: live scoreboard, ball-by-ball feed, predictions + leaderboard,
moderated fan chat, and grounded "Ask the match". A simulator drives an always-live demo
match (`id: demo`), one ball every 2.5s, looping forever (2 innings × 20 overs, then a new cycle;
`seq` keeps increasing across cycles).

**Stack:** Node 22+, Express, `ws`, SQLite via built-in `node:sqlite` (persistent, zero native deps),
vanilla mobile-first web client. Auth: HS256 JWT (Bearer) + scrypt password hashing.

## Run
```bash
npm install
npm start          # http://localhost:3000  (PORT, BALL_MS, DB_PATH, JWT_SECRET via env)
npm test           # contract tests (node:test)
```

**Seeded admin** (override with `ADMIN_EMAIL` / `ADMIN_PASSWORD` in production):
`admin@krikbuzz.live` / `Admin@123` — role `admin`. Signups are always role `fan`
(server-enforced; role in the request body is ignored).

## Contract
| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | → `{token, user}` (201) |
| `POST /api/auth/login` `{email,password}` | → `{token, user}` |
| `GET /api/matches` | `{matches:[match]}` — match includes score/wickets/overs/runRate/currentOver/nextPredictionOver/lastSeq |
| `GET /api/matches/:id/balls?since=<seq>` | `{balls:[...]}` every ball after `seq`, ascending |
| `WS /ws?matchId=<id>&since=<seq>` | replays missed balls in order, then live; each ball is JSON `{type:"ball", seq, ...}`; also `score`, `chat`, `leaderboard`, `innings_end` messages |
| `POST /api/matches/:id/predictions` `{innings, over, bucket}` | auth; bucket `0-5`/`6-10`/`11+`; locked once the over starts (409); one per fan per over (409 on duplicate); scored after the over: 10 exact bucket, 3 adjacent |
| `GET /api/matches/:id/leaderboard` | `{leaderboard:[{userId,name,points,predictions}]}` |
| `POST /api/matches/:id/chat` `{text}` | auth; rate limit 5 msgs/10s (429); AI-style moderation blocks abuse (422); broadcast live over WS |
| `GET /api/matches/:id/chat` | last 100 messages |
| `POST /api/matches/:id/ask` `{question}` | → `{answer}` grounded in stored balls only; refuses what data can't answer |
| `POST /api/matches/:id/simulate` | **admin only** (403 for fans); generates one ball immediately |

Ball object: `{type, seq, matchId, cycle, innings, over (1-based), ballInOver, legal, runs, extra (wide|noball|null),
wicket, batter, bowler, team, score, wickets, legalBalls, overs ("4.3"), runRate, target, commentary, ts}`.
Overs/run-rate count **legal balls only** (wides/no-balls don't advance the over).

## How the hard parts work
- **Reconnect replay:** client stores its last `seq` (localStorage) and reconnects with
  `/ws?matchId=demo&since=<lastSeq>`. Server registers the socket, then synchronously sends all
  stored balls with `seq > since` in order before any live ball can interleave — no gaps, no dupes.
- **AI without inventing stats:** commentary is generated per ball from that ball's fields only
  (batter/bowler/runs/wicket/score) and attached before broadcast, so it never blocks the feed.
  "Ask the match" answers by querying stored balls (top scorer, wickets, score, run rate, target,
  last ball, leaderboard) and explicitly refuses anything else instead of guessing.
  An external LLM (Gemini/Groq/OpenRouter) can be layered on top of the same grounded facts,
  but the numbers always come from the DB.
- **Predictions:** unique constraint `(match, cycle, innings, over, user)` in SQLite stops doubles
  even under races; locking is checked server-side against the live over state; scoring runs when
  the over completes and pushes a fresh leaderboard over WS.
- **Innings summary (G2):** on innings end, a summary with 3 highlights (top scorer, best bowler +
  boundaries, biggest over) is broadcast as `innings_end`.
- **Scaling to 100k fans / 2 instances (G1):** first thing to break is single-process WS fan-out
  and SQLite writes. Move balls/predictions/chat to Postgres, put Redis pub/sub between instances
  (publish each ball once, every instance fans out to its sockets), shard sockets behind a load
  balancer with sticky sessions, and cache the scoreboard/leaderboard reads. The `seq` + replay
  design already makes reconnects safe across instances.

## Deploy
- **Render:** `render.yaml` included — New → Blueprint → this repo. Set `ADMIN_PASSWORD` from the
  generated value in the dashboard. (Free tier disk is ephemeral; attach a persistent disk and set
  `DB_PATH` to it for durable storage.)
- **Railway / any Node host:** `npm start`, set `PORT` (auto), `JWT_SECRET`, `ADMIN_PASSWORD`.
- Note: Vercel serverless is **not** suitable for the long-lived WebSocket + simulator process;
  use a persistent Node host (Render/Railway/Fly) for the live link.

## Tests
`npm test` — 7 contract tests: health/matches, auth+roles+admin-only simulate, balls replay,
WS replay-then-live ordering, prediction lock/duplicate/scoring/leaderboard, chat moderation+rate
limit, grounded ask + refusal. Verified locally with 50 concurrent WS clients: every client
received every ball.
