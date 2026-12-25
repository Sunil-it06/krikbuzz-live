# Krikbuzz Live

A mobile-first cricket match centre with a persistent simulated match, live ball feed, over predictions, leaderboard, fan chat and data-grounded match questions.

## Run locally

Install Node.js 22.13 or newer, then run

```sh
npm start
```

Open http://localhost:3000. No package installation is required. Node 22 may print an experimental warning for its built-in SQLite module.

The simulator writes one delivery every 2.5 seconds. It starts with 24 sample deliveries and continues into a new innings after 20 overs or 10 wickets. Data persists in `data/live.sqlite`.

## Tests

```sh
npm test
```

The tests cover legal balls, wides, wickets, innings rollover, prediction locking and scoring, chat moderation, ordered replay and local fan-out to 50 WebSocket clients.

## Optional language model

Set these environment variables to use an OpenAI-compatible chat completion endpoint.

- `LLM_URL` is the full chat completions URL.
- `LLM_KEY` is the provider API key.
- `LLM_MODEL` is the provider model name.

The model selects a factual commentary line from delivery-specific choices, classifies supported questions, moderates chat and selects three innings highlights. The scorecard supplies all numerical answers. Without a provider, the app uses deterministic commentary, a local question parser, a small word filter and calculated highlights. Model commentary never delays a ball broadcast.

Ask the match supports the score, wickets, overs, run rate, top scorer, current batters, a named batter's runs and balls, the last delivery, and leaders for fours, sixes or boundaries. Unsupported questions receive a scope message.

## Two-instance demo

With Docker Compose available, run

```sh
docker compose up --build
```

Open http://localhost:3000 and http://localhost:3001. Both instances share a SQLite volume and exchange events through Redis. Only the first instance runs the simulator. The optional local `.env` is loaded by both containers. This layout is intended for two containers on the same host. To run without containers, set `REDIS_URL` to the local Redis service and set `SIMULATOR=0` on the second process. Both processes need the same `DB_PATH`.

With the services running, verify cross-instance delivery and ordered replay with

```sh
node scripts/verify-compose.js
```

Set `CENTRE_A_PORT` and `CENTRE_B_PORT` if using different ports.

## Deployment

Run `npm start` on a Node host with a persistent writable disk. Set `PORT` if the host supplies one. `DB_PATH` can point to a SQLite file on the persistent disk. The host must support WebSocket upgrades and serve the app over HTTPS for the installable offline shell.

The service worker caches the app shell and the browser stores the latest scorecard for offline viewing. Live updates and submissions require a connection.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Health status |
| GET | `/api/matches` | Match list |
| GET | `/api/matches/demo` | Current state and recent deliveries |
| GET | `/api/matches/demo/balls?since=12` | Deliveries after sequence 12 |
| GET | `/ws?matchId=demo&since=12` | Ordered replay and live events |
| POST | `/api/matches/demo/predictions` | Submit `{fan, innings, over, bucket}` |
| GET | `/api/matches/demo/leaderboard` | Scored predictions by fan |
| GET / POST | `/api/matches/demo/chat` | Read chat or submit `{fan, text}` |
| POST | `/api/matches/demo/ask` | Ask `{question}` |
| GET | `/api/matches/demo/summary` | Latest completed innings and three highlights |

Over indices are zero-based. Buckets are `0-5`, `6-10` and `11+`. A correct bucket earns 10 points, an adjacent bucket earns 3 and the remaining bucket earns 0.

## Current limits

Fans use browser-local names, which do not establish authenticated identity. Account signup, login, server-enforced roles and the admin simulate contract are unfinished. The simulator runs automatically. The app has not been deployed to a public host. Model-backed features require provider credentials. The two-instance setup shares a local disk and does not support separate hosts.
