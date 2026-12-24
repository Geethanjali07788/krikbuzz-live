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

| ID | Feature area | Implementation |
|---|---|---|---|
| M1 | Accounts & roles | Fan & admin signup/login with JWT & bcrypt |
| M2 | Live scoreboard | Real-time runs, wickets, overs, run rate, target, 3s demo loop |
| M3 | Ball-by-ball feed + AI commentary | WebSocket sub-second delivery, reconnect replay by `seq`, async Gemini commentary |
| M4 | Over predictions | 0-5, 6-10, 11+ buckets, over-start locking, duplicate prevention, 10/3/0 scoring |
| M5 | Live leaderboard | Real-time ranked points across users |
| M6 | Fan chat + AI moderation | WebSocket chat, 5 msg/10s rate limit, keyword + Gemini 422 blocking |
| M7 | Ask the Match | Deterministic SQL/TypeScript aggregation + grounded Gemini Q&A with refusal fallback |
| G1 | Scale to 100k fans | Redis Pub/Sub horizontal fan-out + `ARCHITECTURE.md` scaling plan |
| G2 | AI innings summary | 3-bullet automated summary generated when innings ends |
| Bonus 1 | Voice Ask | Web Speech API voice-to-text input |
| Bonus 2 | Offline PWA Scorecard | Web App Manifest, Service Worker, localStorage offline cache |
| Bonus 3 | Wicket Push Notifications | Browser Notification API alerts on wickets |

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
