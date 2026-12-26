# Krikbuzz Live

A mobile-first cricket match centre with a persistent simulated match, live ball feed, accounts, over predictions, leaderboard, fan chat and data-grounded match questions.

## Run locally

Install Node.js 22.13 or newer, then run

```sh
npm start
```

Open http://localhost:3000. No package installation is required. Node 22 may print an experimental warning for its built-in SQLite module.

The simulator writes one delivery every 2.5 seconds. It starts with 24 sample deliveries and continues into a new innings after 20 overs or 10 wickets. Data persists in `data/live.sqlite`.

## Accounts and roles

Anyone can watch, read chat and ask the match. Predicting and chatting need an account. There are two roles, `fan` and `admin`. Signup always creates a fan.

To create an admin, set `ADMIN_USERNAME` and `ADMIN_PASSWORD` (see `.env.example`) and restart. If that username already exists, it becomes an admin, takes the new password and is signed out everywhere. Removing the variables does not remove the admin role.

Passwords are hashed with scrypt. Sessions last seven days and use an HttpOnly, SameSite=Strict cookie, marked Secure over HTTPS. Ten failed logins for one name from one address block further attempts for 15 minutes, and one address can create 20 accounts in that time. These counters are held in memory by each instance. There is no password reset.

## Tests

```sh
npm test
```

The tests cover legal balls, wides, wickets, innings rollover, prediction locking and scoring, chat moderation, ordered replay, local fan-out to 50 WebSocket clients, accounts, sessions, roles and admin simulation.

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

The repository includes a Render Blueprint in `render.yaml`. Push this project to a GitHub repository, then create a Blueprint in the Render Dashboard and select that repository. The Blueprint creates a Node web service with a 1 GB persistent disk mounted at `/var/data`, sets `DB_PATH` to `/var/data/live.sqlite`, and enables the simulator. Persistent disks require a paid Render web service. Render supplies `PORT` automatically, and the health check uses `/api/health`.

After deployment, set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in the Render service's environment settings if you need an admin account. Set `LLM_URL`, `LLM_KEY` and `LLM_MODEL` there to enable optional model-backed features. The host must support WebSocket upgrades and serve the app over HTTPS for the installable offline shell.

The service worker caches the app shell and the browser stores the latest scorecard for offline viewing. Live updates and submissions require a connection.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Health status |
| GET | `/api/matches` | Match list |
| POST | `/api/auth/signup` | Create a fan account from `{username, password}` |
| POST | `/api/auth/login` | Start a session from `{username, password}` |
| POST | `/api/auth/logout` | End the session |
| GET | `/api/auth/me` | Current user or `null` |
| POST | `/api/matches/demo/simulate` | Admin only. Deliver `{balls}` (1 to 36, default 1) and return them with the new state |
| GET | `/api/matches/demo` | Current state and recent deliveries |
| GET | `/api/matches/demo/balls?since=12` | Deliveries after sequence 12 |
| GET | `/ws?matchId=demo&since=12` | Ordered replay and live events |
| POST | `/api/matches/demo/predictions` | Logged in. Submit `{innings, over, bucket}` |
| GET | `/api/matches/demo/leaderboard` | Scored predictions by fan |
| GET / POST | `/api/matches/demo/chat` | Read chat, or when logged in submit `{text}` |
| POST | `/api/matches/demo/ask` | Ask `{question}` |
| GET | `/api/matches/demo/summary` | Latest completed innings and three highlights |

All POST requests must send `Content-Type: application/json`. Over indices are zero-based. Buckets are `0-5`, `6-10` and `11+`. A correct bucket earns 10 points, an adjacent bucket earns 3 and the remaining bucket earns 0.

## Current limits

Predictions saved under the earlier browser-local names stay on the leaderboard and are not linked to any account. The simulator runs automatically, and admin simulation adds deliveries on top of it. Render deployment requires connecting the repository and creating the service from its Blueprint. Model-backed features require provider credentials. The two-instance setup shares a local disk and does not support separate hosts.
