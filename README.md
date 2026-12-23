# Krikbuzz Live

Krikbuzz Live is a mobile-first cricket match centre for the India AI Open Full Stack Developer Build track. The `demo` room continuously simulates five-over games between fictional Mumbai and Bengaluru teams. Guests can follow the score and ask questions. Signed-in fans can predict overs and join the chat.

[Open the live match centre](https://krikbuzz-live.krikbuzz-live.workers.dev/) · [India AI Open problem statement](https://placement.acciojob.com/aiopen/)

## Run locally

Install Node.js 22.18 or later and use the following commands from this directory. The local server creates its SQLite database on first launch.

```powershell
npm ci
Copy-Item .env.example .env
npm start
```

Open [the local match centre](http://127.0.0.1:3000). The default interval is 2.8 seconds. Run `npm test` for the contract and cricket tests.

### Test accounts

| Role | Setup |
| --- | --- |
| Fan | Sign up in the app, or set `SEED_DEMO_FAN=true` before startup and log in as `fan@example.com` with `DemoFan2026!`. The shared account is intended for local testing. |
| Admin | Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` before the first startup with a fresh, private email. Sign in using the same login endpoint. Keep these credentials in the host's secret store. |

If the configured admin password changes, startup rehashes it and revokes that admin’s sessions in one transaction. Invalid settings and conflicting fan accounts are skipped. Use the same private admin account across restarts. Signup always creates a fan role.

### AI configuration

The Cloudflare deployment uses the Workers AI binding with Llama 3.3 70B by default. This runs within the Workers Free daily allocation and requires no separate API key. A `GEMINI_API_KEY` secret selects Gemini instead. The standalone Node server uses Gemini when configured.

Set `GEMINI_API_KEY` in the local ignored environment or host secrets only if using Gemini. The server also uses the model for moderation, intent verification and ranking highlights.

On standalone Node with no key, the simulator delivers template commentary, supported questions use the built-in intents, chat uses the local abuse filter, and innings highlights are disabled. When a model is configured, chat rejects model outages with HTTP 503 so unreviewed messages stay out of the room.

The commentary library asks for five templates for one outcome at most once every 20 minutes. Validated templates use real player names at delivery time and never invent shot details. The server falls back to a previously saved style or a factual rules-based line. Quota exhaustion can affect moderation and model-assisted questions.

[Gemini structured outputs](https://ai.google.dev/gemini-api/docs/structured-output) · [Gemini rate limits](https://aistudio.google.com/docs/rate-limits)

## Feature status

| Requirement | Implementation and verification |
| --- | --- |
| M1 Auth and roles | Bearer sessions, fan signup, and an environment-seeded admin. Local contract tests cover role enforcement and session revocation. |
| M2 Score and storage | SQLite delivery log and transactional score updates. Legal balls determine overs and run rate. Tests cover no-balls, wides, chase completion, and restart recovery. |
| M3 WebSockets | Ordered catch-up and fan-out. The local suite checks 50 simultaneous clients and crosses replay page boundaries while balls arrive. |
| M4 Predictions | One pick per fan and over. Exact picks score 10, adjacent picks score 3. Predictions for overs that never start are void. The leaderboard updates on each completed over. |
| M5 Chat | WebSocket delivery and a persisted sliding window of 5 attempts per 10 seconds. A local abuse filter runs before model moderation. |
| M6 Match AI | AI-written templates are reused with current ball facts. Lines carry a source label and are saved for replay. All numerical answers are derived from the current game. |
| M7 Product quality | Responsive UI, score reconnect state, recent deliveries, authentication dialogs, and keyboard-accessible forms. |
| G1 Redis fan-out | Single Node instance in this build. |
| G2 Innings summary | Three grounded highlights, ordered by the configured model. Verified on the live scorecard and with a mock provider. Highlight order can be reused. |
| Bonus | Installable PWA caches the last scorecard. Verified with a mobile Chromium context reloaded after its network was disabled. |

## API contract

Write requests use JSON. Protected routes require `Authorization: Bearer <token>`.

| Method and route | Input and result |
| --- | --- |
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{ email, password, name }` → `{ token, user }` |
| `POST /api/auth/login` | `{ email, password }` → `{ token, user }` |
| `GET /api/matches` | `{ matches }`, including the live match `demo` |
| `GET /api/matches/:id/balls?since=<seq>` | `{ balls }`, sorted by sequence, exclusive of `since` |
| `WS /ws?matchId=<id>&since=<seq>` | Ordered `{ type: "ball", seq, ... }` messages and separate room events |
| `POST /api/matches/:id/predictions` | `{ innings, over, bucket }`, where `bucket` is `0-5`, `6-10`, or `11+`. A locked or duplicate pick returns 409. |
| `GET /api/matches/:id/leaderboard` | `{ leaderboard }`, sorted by points |
| `POST /api/matches/:id/chat` | `{ text }` → `{ message }`. Blocked content returns 422 and excess attempts return 429. |
| `POST /api/matches/:id/chat/preview` | Admin only. Checks `{ text }` using the same moderation and rate limit as chat. Returns decision and source (200 or 422) without storing or broadcasting the message. |
| `POST /api/matches/:id/ask` | `{ question }` → `{ answer }` |
| `POST /api/matches/:id/simulate` | Creates one delivery with an admin token |

The prediction target is exposed as `prediction: { innings, over }` on the match and delivery payloads. It uses a match-wide innings ID and a one-based over. A wide or no-ball can lock voting even though it doesn't advance the legal delivery count.

The optional browser check uses Playwright with Chromium installed locally. Run `node scripts/check-offline.mjs http://127.0.0.1:8788/` while the Worker is running.

## Host the app

The Cloudflare deployment uses Workers Free, static assets, and a SQLite Durable Object. To run the same runtime locally and exercise its public contract, use:

```powershell
npm ci
npx wrangler dev --local --port 8788
# Run the following command in a second terminal.
node scripts/check-live.mjs http://127.0.0.1:8788
```

The smoke test measures delivery from the server timestamp to the last of 50 clients. It reads `X-Server-Time` to correct for the test machine's clock and prints the first and slowest client for each ball. Compare the first and last arrival to see whether delays affect all clients or only some connections. Pass the public URL to reproduce the submission check. The output shows which network routes the WebSocket clients used. Add a final `4` or `6` to test a single IP family as a diagnostic. The route label includes `singapore` when the connection uses the regional relay. The manual **Live WebSocket check** GitHub Actions workflow runs the same 50-client test from a standard public Linux runner. It accepts `default`, `mixed`, `standard`, or `hibernation` for comparisons.

To check the signed-in features, run `node scripts/check-flows.mjs <url>`. It signs up two throwaway fans, places picks, confirms the lock and settlement, checks chat delivery and the 429 limit, and reports the longest gap between balls. It leaves those accounts and five chat messages in the room. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in the shell to include the admin simulate route.

Deploy to an account that has Workers Free enabled with `npx wrangler deploy`. Open the site or call `/api/health` to start the match alarm. In the Worker dashboard, use **Settings → Variables and Secrets → Add → Secret** for `GEMINI_API_KEY` and optionally the private admin credentials `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Cloudflare uses the quota-saving commentary mode automatically. Keep Gemini billing disabled for the Free Tier.

[Cloudflare Durable Objects pricing and limits](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### Other Node hosts

Run the included Dockerfile on one always-on service with WebSocket support and persistent storage. The container listens on port 3000 unless the host supplies `PORT`. Mount a persistent volume at `/data` that is writable by the container's `node` user (UID 1000). For Render, the included `render.yaml` uses its Node runtime in Singapore with the 0.5 vCPU, 512 MB plan and a 3 GB persistent disk. The Render service stores its database under `/var/data`. The simulator writes roughly 31,000 deliveries a day at the default interval, so check disk usage during the demo. Configure the secret values in the host dashboard.

[Render WebSockets](https://render.com/docs/websocket) · [Render persistent disks](https://render.com/docs/disks)

Verify the public deployment in a fresh browser session. Check that successive balls arrive, then interrupt and reconnect, make a prediction, send a chat message, and ask for the current scorer. Run the local suite before changes to the deployment.

## AI usage log

| Tool | Contribution | Verification |
| --- | --- | --- |
| OpenAI Codex | Added structured match questions, replay blocks, socket recovery, admin rotation, a validated template library, CI and keyboard fixes. | Used fixed game fixtures, local Worker tests, a Chromium network outage and mobile and desktop focus checks. |
| OpenAI Codex | Corrected conversational intent confirmation and added an admin-only moderation preview. | Compared Workers AI responses with parsed queries and checked model decisions without publishing test messages. |
| OpenAI Codex | Drafted the match server, client, tests, setup and architecture docs from the Round 2 brief. | Compared the endpoint names with the expanded portal brief and ran the local contract and cricket tests. |
| ImageGen | Generated the stadium image in `public/stadium.webp` using the built-in image generation tool. | Inspected the result and checked that score text is readable over the image. |
| Claude Code | Diagnosed delivery latency, fixed match recovery and cadence, and wrote the clock-corrected and signed-in checks. | Imported as a patch. The local test suite and Worker build verify the import. |
| Gemini and Workers AI | Runtime providers for commentary, question intent, moderation, and highlights. | Tests use injected model responses and check that displayed numbers come from the database. |

ImageGen prompt used for the stadium

> Photorealistic editorial sports photography, wide panoramic 3:1 composition for a live cricket scoreboard website hero. A packed Indian cricket stadium at night, seen from the low boundary rope, lush green cricket field, dramatic white floodlights, dark midnight-teal atmosphere, subtle haze, small distant players in white and spectators. Main stadium lights on the right half, left half in deeper shadows for overlay UI legibility. Refined authentic cricket broadcast feel, high contrast, visually quiet. No text, no logos, no typography, no graphics.
