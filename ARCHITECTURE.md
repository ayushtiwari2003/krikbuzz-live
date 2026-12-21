# Architecture
Browser -> Express API + WebSocket hub -> SQLite. Simulator writes sequenced balls, broadcasts type ball. Reconnect since seq replays missed balls in order before live. Predictions unique per user/match/innings/over, locked at over start, scored 10/3. Chat rate limit and moderation. Ask reads stored balls only, refuses unknown. Scale: Redis pub/sub across WS instances, Postgres, sticky sessions.
Data: users, matches, balls(seq), predictions, chat.
