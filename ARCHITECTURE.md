# Krikbuzz Live Architecture

## System overview

```mermaid
flowchart LR
    Browser[Browser]

    subgraph Client["React + TypeScript client"]
        UI[Live scorecard and fan features]
        SW[Service Worker<br/>app shell and asset cache]
        LS[(localStorage<br/>auth and score snapshot)]
        WSClient[WebSocket client<br/>reconnect from last seq]
        UI --- LS
        UI --- SW
        UI --- WSClient
    end

    subgraph Server["Node.js / Express process"]
        HTTP[REST API<br/>auth, matches, predictions, chat, Q&A]
        WSS[raw ws server<br/>replay and live fanout]
        Ticker[Demo ticker and admin scoring]
        Pool[PostgreSQL connection pool]
        Moderation[Chat moderation]
        Aggregation[Deterministic match-stat aggregation]
        HTTP --> Pool
        HTTP --> Moderation
        HTTP --> Aggregation
        Ticker --> Pool
        Ticker --> WSS
        HTTP -->|committed events| WSS
    end

    DB[(PostgreSQL)]
    Gemini[Gemini API<br/>moderation and Ask the Match]

    Browser --> Client
    UI -->|HTTP / JSON| HTTP
    WSClient <-->|WebSocket| WSS
    Pool <-->|SQL| DB
    Moderation -->|moderation prompt| Gemini
    Aggregation -->|grounded context and question| Gemini
```

The client uses REST to load a snapshot and submit user actions. It opens a WebSocket for live score, ball, and chat events. The server runs Express and `ws` on the same HTTP server. PostgreSQL is the persistent source of truth; the browser's localStorage cache is only a convenience for offline display.

On startup, the server ensures a `demo` match exists and begins appending demo deliveries. An admin can also submit a ball through the protected ball-entry route. The server commits ball and score changes before broadcasting them.

## PostgreSQL data model

The repository currently has no schema migration or database bootstrap file. The following is the logical model inferred from the server's SQL queries and inserts; it documents the columns and relationships the application expects, not a versioned DDL contract.

| Table | Important fields | Relationship and constraints |
|---|---|---|
| `users` | `id`, `name`, `email`, `password_hash`, `role` | Email must be unique. `role` is `fan` or `admin`. Passwords are bcrypt hashes. |
| `matches` | `id`, `title`, `team_a`, `team_b`, `status`, `innings`, `runs`, `wickets`, `legal_balls`, `target` | `id` is the match key. The server inserts `demo` if absent. |
| `balls` | `match_id`, `seq`, `innings`, `over_num`, `ball_in_over`, `batter`, `bowler`, `runs`, `extra_type`, `is_wicket`, `wicket_type`, `commentary` | References `matches.id`. `(match_id, seq)` must be unique and `seq` orders replay. |
| `predictions` | `id`, `user_id`, `match_id`, `innings`, `over_num`, `bucket`, `points` | References `users.id` and `matches.id`. A unique constraint on `(user_id, match_id, innings, over_num)` enforces one prediction per user per over. |
| `chat_messages` | `id`, `match_id`, `user_id`, `user_name`, `text` | References `matches.id` and `users.id`; message history is queried by match and insertion order. |

Match and ball data are related one-to-many. Users can have many predictions and chat messages; each prediction and chat message belongs to one user. The leaderboard aggregates prediction points by user for a match.

The application expects the uniqueness constraints described above: prediction duplicates are handled through PostgreSQL's unique-violation response, and ball sequence numbers are used as replay cursors. Provision these constraints when creating the schema.

The following minimal schema can be used for a fresh local development database. Keep it aligned with application queries if the model changes; production deployments should manage schema changes through versioned migrations.

```sql
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('fan', 'admin'))
);

CREATE TABLE matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL,
  innings INTEGER NOT NULL DEFAULT 1,
  runs INTEGER NOT NULL DEFAULT 0,
  wickets INTEGER NOT NULL DEFAULT 0,
  legal_balls INTEGER NOT NULL DEFAULT 0,
  target INTEGER
);

CREATE TABLE balls (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_num INTEGER NOT NULL,
  ball_in_over INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  extra_type TEXT,
  is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_type TEXT,
  commentary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, seq)
);

CREATE TABLE predictions (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings INTEGER NOT NULL,
  over_num INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, match_id, innings, over_num)
);

CREATE INDEX predictions_match_user_idx ON predictions (match_id, user_id);

CREATE TABLE chat_messages (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX chat_messages_match_id_idx ON chat_messages (match_id, id DESC);
```

## Key engineering trade-offs

### Raw `ws` instead of Socket.IO

The project uses the small `ws` implementation over the existing HTTP server. This avoids Socket.IO's additional protocol and dependency for the current single-process app. In exchange, the application owns reconnect behavior, replay cursors, event ordering, deduplication, and future multi-node fanout. It does not get Socket.IO rooms, acknowledgements, or a built-in Redis adapter.

### Buffered replay to reduce missed or duplicated balls

Each connection supplies `matchId` and its last seen `since` sequence. During replay, the server marks the socket as replaying and buffers newly broadcast events. It sends stored balls in ascending sequence, emits `replay_complete`, then flushes the live buffer. The client resumes from its greatest sequence and merges balls by `seq`, making repeat deliveries harmless.

This closes the gap between the replay query and live delivery in one server process. It is not a distributed-consistency mechanism: multiple server instances need a shared event stream and a coordinated replay/live handoff.

### Deterministic data before AI prompts

Ask the Match loads ball records in sequence and computes batter and bowler statistics in server code before building the Gemini prompt. The model receives verified data rather than being asked to derive scores from unstructured commentary. A deterministic fallback handles common score/stat questions if Gemini is unavailable.

The current implementation performs this deterministic aggregation in Node over SQL query results; it is database-backed but is not a SQL `GROUP BY` aggregation. This keeps the described source of truth clear and avoids presenting model-generated statistics as authoritative.

### Non-blocking commentary

Score persistence and WebSocket score/ball broadcasts should not wait for an LLM call: external model latency or failures must not delay the authoritative score. The current demo path broadcasts commentary already stored with the ball and does not include a separate Gemini commentary-generation worker. If generated commentary is added, run it asynchronously after the ball transaction commits, attach its result to the original `seq`, and publish it as an optional update. Do not make the score write depend on the commentary call.

### Demo state and authorization limits

The demo ticker pause flag and chat rate-limit timestamps live in process memory. They reset at restart and are not shared by multiple instances. Admin signup currently infers the role from the email text; this must be replaced with trusted role provisioning before public use.

## Scaling to 100,000 concurrent fans

### What breaks first

The first bottleneck is likely the single Node.js process's WebSocket fanout, not the database's per-request connection count. Every ball or score broadcast walks the connected sockets, filters them by match, and calls `send`. With 100,000 subscribed fans, this is O(number of fans) work per event. The single event loop also handles socket callbacks, JSON framing, HTTP requests, and replay processing. Slow clients can accumulate outbound buffers and memory pressure; operating-system file-descriptor and load-balancer connection limits must also be raised and monitored.

The next pressure points are:

1. **Reconnect/replay load:** a reconnect storm can issue many PostgreSQL replay queries. Long disconnects can request large ball histories, while live events are buffered per replaying socket.
2. **Single-process state:** rate limits and the simulation pause flag differ between instances and reset on restart.
3. **Database contention:** the `pg` pool is shared by REST, replay, and the demo ticker. Reconnect bursts and chat/prediction writes can consume the pool.
4. **External AI latency and quotas:** synchronous moderation calls add latency to chat submissions and should be capacity-managed; model calls must never be made per score fan.
5. **Network egress and backpressure:** each live event must still be delivered to every subscribed client. Horizontal scaling spreads this work but does not eliminate per-recipient egress.

### Redis Pub/Sub plus Redis Sorted Sets

For a horizontally scaled WebSocket tier:

- **Redis Pub/Sub** distributes each committed match event to every application instance. Each instance publishes only to its locally connected sockets for that match. This avoids broadcasting from one process that cannot see the other processes' clients.
- **Redis Sorted Sets** provide a replayable event window. Store each ball/event under a match-specific key such as `match:demo:balls`, using `seq` as the sorted-set score and the serialized event as the member. A reconnecting client can request entries with scores greater than its `since` cursor in ascending order.
- **Use both paths together:** Pub/Sub is low-latency but ephemeral; a disconnected subscriber can miss a message. The Sorted Set supplies bounded history for catch-up. Subscribe to live events, buffer them, read the sorted-set history after the client cursor, then flush only events whose sequence exceeds the last delivered sequence. Keep sequence numbers authoritative and deduplicate by `(matchId, seq)`.
- **Bound retention:** trim old sorted-set members according to the replay window and persist the full historical record in PostgreSQL. Redis is the fast event/replay layer, not the permanent match database.
- **Protect the commit/publish boundary:** a process can crash after a PostgreSQL commit but before publishing. A transactional outbox (or another reliable change stream) can publish committed events to Redis without silently losing that transition.

Redis enables multiple WebSocket nodes to share event delivery and replay state, but at 100,000 connections the system still needs horizontal WebSocket capacity, load-balancer connection support, per-node backpressure limits, monitoring, and database/AI request controls. Redis Pub/Sub and Sorted Sets are scaling components, not substitutes for those capacity limits.
