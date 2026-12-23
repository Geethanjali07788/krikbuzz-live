# Krikbuzz Live

Krikbuzz Live is a real-time cricket match companion. It combines a live scorecard and ball feed with fan predictions, a leaderboard, moderated chat, and match-aware AI Q&A. The demo match is `demo`.

## Technology

- **Client:** React 19, TypeScript, Vite, Tailwind CSS 4
- **Server:** Node.js, TypeScript, Express 5
- **Live delivery:** WebSocket using `ws`
- **Data and identity:** PostgreSQL, JWT, bcrypt
- **AI:** Google Gemini API (`gemini-2.5-flash`) for chat moderation and Ask the Match
- **Offline/browser features:** Service Worker, Web App Manifest, browser storage and Web Speech/Notification APIs where supported

## Local setup

### Prerequisites

- Node.js 20.19+ or 22.12+ and npm
- A PostgreSQL database reachable from the server
- A Gemini API key for AI moderation and Q&A (the app has a deterministic Q&A fallback if Gemini is unavailable)

### 1. Configure PostgreSQL

Create a database, then execute the minimal development DDL in [ARCHITECTURE.md](./ARCHITECTURE.md) using your PostgreSQL client. For example, create a database named `krikbuzz`, connect to it with `psql`, then paste the documented `CREATE TABLE` statements. The server creates the `demo` match row on startup, but it does **not** create or migrate database tables. This repository currently has no checked-in schema migration/bootstrap script.

### 2. Configure the server

From the repository root, copy [server/.env.example](./server/.env.example) only if you do not already have a local `.env`, then edit it:

```powershell
if (-not (Test-Path server\.env)) { Copy-Item server\.env.example server\.env }
```

Set `DATABASE_URL` to your PostgreSQL connection string and replace the Gemini and JWT placeholders with values for your local environment. Keep real credentials out of source control. The example values are placeholders, not usable credentials.

### 3. Install dependencies

Run each command from its package directory:

```powershell
Set-Location server
npm install
```

In a second terminal:

```powershell
Set-Location client
npm install
```

### 4. Start the server and client

In the server terminal:

```powershell
npm run dev
```

The API listens on port `4000` by default. In the client terminal:

```powershell
npm run dev
```

Open the Vite URL printed in the client terminal (normally `http://localhost:5173`). The client defaults to `http://localhost:4000` for the API. To use a different API origin, set `VITE_API_URL` in the client environment before starting Vite.

### 5. Create a local login

There are no seeded login accounts. Use **Sign up** in the app and choose a name, email, and password:

- **Fan:** use an email address that does not contain `admin`, for example `fan@example.test`.
- **Admin demo account:** use an email address containing `admin`, for example `admin@example.test`.

The current demo implementation assigns the `admin` role based on the email text during signup; this is intentionally documented for local testing, **not an acceptable production authorization policy**. Do not expose this behavior publicly. Production deployments should assign administrator privileges through a trusted allowlist or administrative workflow.

### 6. Run checks

The server contract suite calls the running API at `http://localhost:4000`, so keep the server and database running:

```powershell
Set-Location server
npm test
```

Build the client from its package directory:

```powershell
Set-Location client
npm run build
```

## Render and Vercel deployment

### Render API

Create a Render Web Service using `server/` as its root directory:

- **Build command:** `npm ci && npm run build`
- **Start command:** `npm start`
- **Environment:** `DATABASE_URL`, `JWT_SECRET`, and `GEMINI_API_KEY`; Render supplies `PORT`

Provision the PostgreSQL schema described in [ARCHITECTURE.md](./ARCHITECTURE.md) before starting the service. Set a strong JWT secret and use a production-safe admin provisioning policy before allowing public signup.

### Vercel client

Create a Vercel project using `client/` as its root directory and configure:

- **Build command:** `npm run build`
- **Output directory:** `dist`
- **Environment variable:** `VITE_API_URL=https://<your-render-service-domain>`

Use the Render service's HTTPS origin as the API URL (without an API path suffix). The client derives the WebSocket endpoint from that origin and upgrades `https` to `wss` automatically. `VITE_API_URL` is included in the public client bundle; do not put secrets in it.

## Feature status

The repository does not include the competition rubric's definitions for the `M` and `G` identifiers. The rows below map those identifiers to the capabilities that can be verified in the current code; align the labels with the official rubric if it defines them differently.

| ID | Feature area | Status | Implementation notes |
|---|---|---|---|
| M1 | Live scorecard and demo match | Implemented | Score, wickets, overs, run rate, teams, and a startup-created `demo` match. |
| M2 | Ball-by-ball live updates | Implemented | Ordered ball records, raw WebSocket delivery, reconnect replay by `seq`, and client-side sequence deduplication. |
| M3 | Accounts and roles | Implemented for demo | Signup/login use bcrypt and JWT. Fan is the default; the current email-substring admin assignment is not production-safe. |
| M4 | Over predictions | Implemented | Run buckets (`0-5`, `6-10`, `11+`), current/past-over locks, and duplicate protection. |
| M5 | Leaderboard | Implemented | Match leaderboard reports points and prediction counts, limited to the top 25. |
| M6 | Fan chat | Implemented | Keyword and Gemini moderation, WebSocket broadcast, and a five-message/10-second per-process rate limit. |
| M7 | Ask the Match | Implemented | Match and ball data are aggregated before the Gemini prompt; deterministic answers are available as a fallback. |
| G1 | Admin match operations | Implemented | Admin-only manual ball entry and a simulation pause/resume endpoint. Role assignment during signup remains demo-only. |
| G2 | Service reliability and verification | Partial | Health endpoint, WebSocket replay, offline cache, and contract tests exist. No database migrations, distributed rate limiting, or production observability are included. |
| Bonus | Voice Ask | Implemented where supported | Uses the browser's SpeechRecognition/WebKit SpeechRecognition API to populate the Ask input; browser support and permission requirements vary. |
| Bonus | Offline PWA Scorecard | Partial | Installable manifest, cached app shell/assets, and a localStorage snapshot of match/balls. Offline data can be stale; API-backed actions do not work offline. |
| Bonus | Wicket Push Notifications | Partial | Uses the browser Notification API when a live WebSocket wicket arrives and the user has granted permission. There is no push subscription server or service-worker push delivery, so this is not background Web Push. |

## AI usage log

| Tool/service | Use |
|---|---|
| Google Gemini API (`gemini-2.5-flash`) | Runtime chat moderation and Ask the Match. The Q&A path sends match context and server-derived batting/bowling statistics to Gemini, with deterministic fallback answers. The current checked-in backend does **not** generate live commentary with Gemini; ball commentary is delivered from stored/demo ball data. |
| GitHub Copilot | AI-assisted scaffolding, implementation support, tests, and debugging. |
| ChatGPT | AI-assisted scaffolding, documentation, tests, and debugging. |

## Security and deployment notes

- Replace the example JWT secret with a strong secret. The server currently has a development fallback if `JWT_SECRET` is omitted; do not rely on that in deployment.
- Configure admin access through a trusted process before public deployment; the current signup role rule is only for the demo.
- The in-memory chat rate limiter and simulation pause state are per server process and do not coordinate across multiple instances.
- The current PostgreSQL client configuration disables certificate verification; configure verified TLS for production database connections.
- Use TLS, database credentials with least privilege, and an appropriately secured Gemini key in deployment.
