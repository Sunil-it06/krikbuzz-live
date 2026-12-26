# Architecture

## Delivery flow

The simulator runs every 2.5 seconds in the Node process. It calculates a delivery from the previous innings state and writes the delivery, updated state and any completed-over prediction scores in one SQLite transaction. After commit, it broadcasts the delivery to all connected match clients. Sequence numbers come from SQLite's increasing integer key.

## Reconnection

The browser retains the highest sequence it has processed. It connects with that value in the `since` parameter. The server reads subsequent deliveries in ascending order and writes them to the socket before adding it to the live subscriber set. Both operations run in the same event-loop turn, so a new delivery cannot be inserted between replay and subscription. The browser ignores sequence numbers it has already processed.

## Score and predictions

Wides add an extra without advancing the legal-ball count. The simulator stores batting figures and a score snapshot with every delivery. The over index is derived from legal balls. A separate started flag handles a wide as the first delivery of an over.

Predictions are stored with a unique key of fan (the account username), innings and over. The server accepts the next available over before it starts. At the sixth legal ball, it scores that over's predictions and updates the leaderboard. The name is taken from the session, never from the request body.

## Accounts and roles

Users and sessions live in the shared SQLite file, so a session works on both instances. The database holds a scrypt hash for each password and a SHA-256 hash of each session token. The role is read from the database on every protected request. POST requests must be JSON and, when an Origin header is present, come from the same host.

Admin simulation runs the same delivery step as the timer. That step reads the state inside its write transaction, so two instances cannot both extend the same previous state.

## Commentary and questions

The delivery contains a factual commentary line immediately. An optional model call runs after broadcast and selects a line from factual choices derived from that delivery. The server stores and broadcasts the revised line. A provider failure leaves the factual line in place. At innings end, the server stores three calculated highlights and may ask the model to select three from four factual candidates.

Questions cover the current score, wickets, overs, run rate, top scorer, current batters, named batter figures, the last delivery and boundary leaders. Answers are constructed from stored state and delivery records. An optional model classifies supported paraphrases into fixed question types. Unsupported questions receive a scope message.

## Chat

Chat is stored in SQLite and broadcast over the same connection. The process tracks a five-message, ten-second window per username. A configured model can classify abusive messages. A basic word filter also operates without a model.

## At 100,000 fans

One process would first face socket write pressure and memory use from slow clients. Replays and the synchronous SQLite writer would also become bottlenecks. A larger deployment would need a shared durable event log and database, a broker for cross-instance fan-out, bounded per-client queues and reconnect capacity planning.

## Two instances

When `REDIS_URL` is set, each instance publishes events to a Redis channel and subscribes to events from the other instances. Each hub tracks the last sequence sent to each socket. A gap triggers a read from the shared SQLite ball log. A restored subscription also replays missed balls. The Compose example runs one simulator and two hubs against a shared local volume. Chat events published during a Redis outage are available through the chat history endpoint.

## Boundaries

The app defaults to one process and one local SQLite file. There is no password reset and no public deployment. The 50-client test measures local delivery latency and does not establish production capacity. Redis protocol behavior is tested against a test server, and the Compose setup still requires a real Docker engine for end-to-end verification.
