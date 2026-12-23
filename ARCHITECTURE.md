# Architecture

Krikbuzz shares cricket logic, Express API routes, SQL queries and the static client between the standalone Node service and the Cloudflare deployment. SQLite is the source of truth in either runtime. On Cloudflare, a SQLite Durable Object owns the simulator, API and hibernatable WebSocket room. Worker Static Assets serves the client. The Worker uses its Workers AI binding by default and selects Gemini when the server-side key is configured.

```mermaid
flowchart LR
  Browser <-->|"Hosted HTTPS and WSS"| Worker["Cloudflare Worker"]
  Worker --> Assets["Static assets"]
  Worker <--> Room["MatchRoom Durable Object"]
  Alarm["2.45-second alarm"] --> Room
  Room <-->|"State, balls and replay blocks"| EdgeDB[("Durable Object SQLite")]
  Room <-->|"Templates, moderation, intents and highlights"| Model["Workers AI or configured Gemini"]
  Browser["Browser and offline scorecard"] <-->|"HTTP and WebSocket"| API["Node service"]
  Simulator["2.8-second simulator"] --> Writer["Delivery transaction"]
  API -->|"admin simulation and mutations"| Writer
  Writer --> DB[("SQLite on persistent disk")]
  DB --> API
  Writer -->|"after commit"| Hub["Per-match WebSocket room"]
  DB -->|"ordered reconnect replay"| Hub
  Hub --> Browser
  DB -->|"pending commentary and innings facts"| AI["Structured AI provider"]
  API <-->|"chat verdict and question intent"| AI
  AI -->|"validated selections"| DB
  AI -->|"commentary and highlights"| Hub
```

## Data model

| Table | Key and invariant |
| --- | --- |
| `replay_blocks` | A compressed copy of 256 final delivery frames keyed by match and first sequence. |
| `users` | Unique normalized email, scrypt password hash with per-user salt, and a server-assigned role. |
| `sessions` | Digest of an opaque random bearer token, expiry and user ID. |
| `matches` | Match ID, current sequence number and simulator state. |
| `balls` | Primary key `(match_id, seq)`. Each payload contains the delivery facts and score after the delivery. The nullable commentary field is also the durable record of outstanding AI work. |
| `predictions` | Primary key `(match_id, user_id, innings, over)`. Stores a bucket, settlement points, timestamp and any void marker. |
| `chat` and `chat_attempts` | Accepted messages have their own IDs. A second table reserves rate-limit slots before asynchronous moderation. |
| `innings_summaries` | Primary key `(match_id, innings)`. Stores three verified statements in the order chosen by the model. |

## Delivery and reconnect

The simulator starts from the last committed state. Each write advances the sequence, inserts the ball, updates the score, and settles eligible predictions in one transaction. Wides and no-balls add runs and count as the start of an over without incrementing its legal-ball count. The simulator alternates five-over innings and rolls into a new game after the chase. The sequence and global innings ID keep increasing across games and process restarts.

The browser loads a score snapshot with a cursor, then opens the WebSocket with that cursor. The server pages through deliveries with `seq > cursor` in ascending order and yields between pages. The queries continue through any deliveries committed while replay is running. The Cloudflare room shares sealed replay blocks and tracks live-ready sockets separately, so live fan-out skips replaying sockets. Once the cursor equals the latest sequence, room admission and the `ready` message happen in the same synchronous event-loop turn. Live messages then follow on the same ordered socket. The client ignores duplicates, reconnects if it observes a gap, and refreshes chat and leaderboard after `ready`. HTTP replay takes a fixed high-water mark and streams the matching rows in bounded pages.

## Predictions

An over is open until its first delivery, including an extra. During a running over the next over is open. The server evaluates the target and inserts the unique pick within the same write transaction. Settlement includes all runs in that over, including extras and shortened final overs. If an innings ends before an open over starts, its picks are void. Leaderboard totals include settled picks across all demo games.

## AI guardrails

A sample serialized template request including schema measured 607 UTF-8 bytes. At an estimated 200 input and 150 output tokens per call, 72 calls would use about 2,596 neurons per day at [Workers AI rates](https://developers.cloudflare.com/workers-ai/platform/pricing/) for Llama 3.3 70B FP8. This is an estimate, not measured usage. Prompt lengths vary and the daily free allocation of 10,000 is shared with other AI features.

The server asks for five templates for the least populated delivery type every 20 minutes at most, stopping at 20 per type. A persisted attempt timestamp also limits retries after a restart. Only cricket phrases consistent with that outcome and valid player slots survive validation. The in-memory bank avoids recent repeats. An existing model choice or deterministic line covers empty categories. Replay reads the saved line. A model call never blocks delivery.

“Ask the match” recognizes common questions locally. For conversational phrasing the model verifies a proposed metric, known player, team and period against the original question. The provider receives string-only enums with `none` for absent entities. Its only alternative to the proposed metric is `unknown`, so a question about the current score cannot be redirected to the first innings. A response must match all four fields exactly, without extra fields. Unknown names, mixed requests, unsupported periods and disagreement are refused. Only the current game is decoded, starting at its stored sequence. Server logic counts legal balls, separates bat runs from extras and calculates all statistics. Unsupported questions receive a refusal. A model completion cannot supply a number or add a new database operation. Chat uses a fast local abuse filter followed by the model with a strict allow/block response when configured. Messages appear in the room only after moderation and a successful insert. Innings summaries use the same validated selection approach for three server-computed statements.

## Cloudflare Free limits

A 140,000-ball cold replay uses 545 sealed 256-ball blocks plus 480 recent rows, or 1,025 data rows instead of 140,000 per fan. Fifty independent cold reads use about 51,250 instead of 7 million, excluding metadata. Missing blocks fall back to the original rows. Four decoded pages can be shared in memory. The free allowance is 5 million rows read per day. A commentary cursor avoids rescanning completed deliveries. The last 120 are checked on restart.

Workers does not document WebSocket bufferedAmount. During catch-up we pause for 12 ms after roughly 32 KiB and verify sequence and socket state. This limits send bursts without requiring a new acknowledgement protocol. It cannot guarantee a bound on the transport queue for arbitrarily slow clients. All original rows remain, with compact versioned keys for new records. Monitor storage including the extra block copies.

A Durable Object alarm schedules deliveries every 2.45 seconds to leave 550 ms for scheduling delays before a three-second gap. A request that finds the match overdue now delivers the ball itself. The ball row carries the compressed post-delivery state so the Cloudflare simulator can recover from the newest row without a second state write on every ball. The primary key services replay. Cloudflare queries for innings and match totals use the first delivery sequence as a range bound. The Worker uses cached model choices to avoid making a provider request per delivery.

The default cadence is about 35,300 deliveries and alarm schedules per day. A saved model choice is written with its ball, so a delivery normally costs one row insert and one alarm schedule. That is about 70,500 of the account's 100,000 daily Durable Object row writes before other activity. Free limits are account-wide. Alarms may run late during provider maintenance. The live simulator and chat depend on those account quotas, and AI features also depend on the Workers AI or Gemini quota.

### Singapore WebSocket relay

The optional Singapore relay is disabled on the live deployment. The public load test saw more tail latency and a readiness timeout with it enabled. When enabled, connections that enter Cloudflare at Singapore use a single regional relay. It opens one upstream WebSocket to the match room while there are subscribers and sends each received event to the regional sockets. The origin stays the only writer and the replay source. The relay shares concurrent replay-page requests and keeps a bounded recent-frame cache. After a lost upstream connection, affected fans reconnect with their last sequence. Initial relay failures fall back to the origin, and other Cloudflare points of presence connect to the origin directly.

The relay stores no match data and uses one outbound stream. It closes the stream when the last subscriber leaves. Because that outbound stream can keep the relay active while fans are connected, its duration counts toward the Workers Free account quota.

### WebSocket transport measurements

The public endpoint defaults to Cloudflare's hibernatable WebSockets to conserve the Free plan compute quota. The smoke test can also compare the opt-in standard WebSocket transport on the same stream. Both modes preserve the sequence cursor and use the same replay code. Standard WebSockets keep the object resident for the duration of the connection, so they are useful for diagnosis and have a less favorable idle compute profile.

On the release build, the default public link delivered six balls to all 50 clients in at most 111 ms from a GitHub-hosted runner. A separate six-ball run from the local network reached all 50 clients within 1 second on four balls and peaked at 2,800 ms. Both runs delivered every ball exactly once in order and replayed missed balls in sequence. Neither run recorded clock offset or the state of the local link.

The GitHub Actions run records the six-ball measurement above. The updated smoke test estimates clock offset and reports both first and last arrivals so future runs can distinguish overall delay from differences between clients. [GitHub Actions run](https://github.com/bhavyaxtech/krikbuzz-live/actions/runs/51327237668)

### Deployment checks on 23 December 2026

Public link [Krikbuzz Live](https://krikbuzz-live.krikbuzz-live.workers.dev/) at source `52c4129`, Worker version `08b09672-dffd-483d-9d4d-21f8df94ccb6`. Previous version `041a618c-8ead-417a-9ecf-ee90c5c39a86` supports the compact decoder. No rollback was needed.

| Check | Observed result |
| --- | --- |
| Unit and contract suite | 21/21 passed locally and [on GitHub](https://github.com/bhavyaxtech/krikbuzz-live/actions/runs/51373513039). Worker dry run passed. |
| Health and cadence | HTTP 200. Sequence moved from 6670 to 6672. Longest gap in the signed-in sample was 2,452 ms over 11 balls. |
| Default public route, local network | **Failed the one-second target.** 50 clients received 20 balls each in order. 970/1,000 arrivals within 1 second. 14/20 balls on time for everyone. Three missed balls replayed. IPv6 AMS (35), IPv4 SIN (15). |
| [GitHub public check](https://github.com/bhavyaxtech/krikbuzz-live/actions/runs/51374231308) | 50 clients, 6 balls, 300/300 within 1 second. Two replayed. IPv4 CMH (38), ORD (12). This shorter sample does not override the local failure. |
| Auth, chat and predictions | Guest and fan denied simulation, admin created ball 6712. Five chat messages delivered, sixth returned 429. Abuse filter returned 422 without changing history. Over 3 locked at 6713 and yielded 5 runs, for awards of 10 and 3. |
| Questions | Game 112, MUM 39/2 at 4.4 overs. Two legal balls left. Reddy and Nair tied at one wicket. Mehta led with two boundaries. Over 2 yielded 13. Bengaluru had not batted. Previous-over rate and a different international game were refused. Two extra conversational prompts asking for the batting leader and current score were also refused despite supported direct forms. |
| Replay | Since 0 yielded sequences 1–6734. Since 255, 256, 257 returned 6481 rows each starting at 256, 257, 258 respectively as the match advanced. All overlapping records matched. Ball 3490 now reports a completed chase. |
| Offline test | Chromium at 375 px left Live in 12 ms after an offline event. After 15 seconds it received 6750–6756 in order. Offline reload showed 40/0 at 6757, then recovered to 6760. Focus and layout checks passed at 375 and 1366 px. |
| Storage projection | 10,000 simulated balls in local SQLite used 3,915,776 bytes before blocks and 4,407,296 bytes including blocks. At 2.45 seconds per ball, 39 days projects to 606 MB excluding other tables, existing data and live database overhead. No guarantee of uptime or capacity. |

The performance script measures server creation to client receipt using estimated clock offsets. Clock offset and minimum round trip were +100 and 303 ms locally, −108 and 139 ms on GitHub. Negative first arrivals reflect estimation uncertainty. The slowest local ball had 1,843 ms between first and last clients, independent of the clock offset.

| Network | Sequence | First (ms) | p95 (ms) | Last (ms) |
| --- | ---: | ---: | ---: | ---: |
| Local | 6683 | 539 | 1152 | 2382 |
| Local | 6684 | 175 | 297 | 298 |
| Local | 6685 | 150 | 328 | 329 |
| Local | 6686 | 226 | 718 | 719 |
| Local | 6687 | 162 | 257 | 288 |
| Local | 6688 | 166 | 253 | 266 |
| Local | 6689 | 174 | 287 | 287 |
| Local | 6690 | 180 | 282 | 282 |
| Local | 6691 | 187 | 250 | 1010 |
| Local | 6692 | 501 | 1598 | 1678 |
| Local | 6693 | 130 | 262 | 406 |
| Local | 6694 | 208 | 939 | 1059 |
| Local | 6695 | 216 | 1033 | 1033 |
| Local | 6696 | 134 | 277 | 277 |
| Local | 6697 | 159 | 820 | 945 |
| Local | 6698 | 235 | 375 | 1054 |
| Local | 6699 | 141 | 257 | 271 |
| Local | 6700 | 149 | 254 | 264 |
| Local | 6701 | 154 | 250 | 260 |
| Local | 6702 | 262 | 884 | 955 |
| GitHub | 6733 | -26 | 70 | 78 |
| GitHub | 6734 | -30 | 68 | 75 |
| GitHub | 6735 | 65 | 154 | 160 |
| GitHub | 6736 | -18 | 77 | 84 |
| GitHub | 6737 | -19 | 78 | 87 |
| GitHub | 6738 | 20 | 113 | 122 |

Five observed AI-template lines from the public history follow.

- Vivek Pai concedes one run to Rohan Kulkarni.
- one for Arjun Mehta off Vivek Pai.
- Rohan Kulkarni gets one.
- Siddharth Rao takes a single.
- Manav Kale concedes one run to Pranav Bhat.

Validation tests rejected examples such as “{batter} takes two.” for a single and “{batter} is out LBW.” for an unspecified wicket. Production does not retain rejected model output. One sample showed 25 template-backed deliveries. Some other outcomes still use a previously selected line or a factual fallback while the library fills.

### Phone hotspot retest on 23 December 2026

**Passed in this run.** All 50 clients received all 20 consecutive balls (6894–6913) exactly once and in order. All 1,000 measured arrivals were under one second. The slowest arrival was 907 ms on ball 6894. A reconnecting client also replayed two missed balls in order. Replay events are excluded from the 1,000 live arrivals.

The test used the same public deployment and the default route, with no forced IP family or socket mode. Run it from the repository root with the following command.

```sh
node scripts/check-live.mjs https://krikbuzz-live.krikbuzz-live.workers.dev/ 0 20
```

| Cloudflare route | Clients | Slowest arrival |
| --- | ---: | ---: |
| IPv4 Singapore (SIN) | 29 | 907 ms |
| IPv6 Amsterdam (AMS) | 21 | 759 ms |

The estimated clock offset was +81 ms, the minimum clock sample round trip was 284 ms, and the largest first-to-last arrival spread was 754 ms. One-way times are estimates. The preceding hotspot run recorded 999 of 1,000 arrivals under one second, with one at 1,064 ms. The two samples show that delivery times vary even without a deployment change.

| Sequence | First (ms) | p95 (ms) | Last (ms) |
| --- | ---: | ---: | ---: |
| 6894 | 153 | 262 | 907 |
| 6895 | 196 | 245 | 250 |
| 6896 | 203 | 244 | 244 |
| 6897 | 414 | 419 | 419 |
| 6898 | 123 | 241 | 248 |
| 6899 | 222 | 244 | 251 |
| 6900 | 123 | 245 | 250 |
| 6901 | 235 | 246 | 850 |
| 6902 | 140 | 248 | 252 |
| 6903 | 146 | 660 | 660 |
| 6904 | 154 | 243 | 249 |
| 6905 | 161 | 244 | 250 |
| 6906 | 167 | 247 | 252 |
| 6907 | 126 | 243 | 250 |
| 6908 | 180 | 252 | 270 |
| 6909 | 188 | 260 | 597 |
| 6910 | 183 | 246 | 256 |
| 6911 | 303 | 308 | 308 |
| 6912 | 208 | 242 | 248 |
| 6913 | 215 | 244 | 759 |

## What changes at 100,000 fans

Socket count, memory per connection, outbound bandwidth and reconnect traffic would hit the single process first. A 450-byte event every 2.8 seconds to 100,000 fans is about 16 MB/s of outbound payload before framing, TLS, chat, and replay. Connections with an overflowing send buffer are dropped and recover by replay. This build caps the hub at 2,000 simultaneous connections to bound local resource use.

The single match room breaks first. Its connection guard rejects new sockets at 2,000, far below 100,000 fans. A single broadcast loop would also concentrate all send work on one object. For horizontal scale, run one elected simulator writer, put the durable event log and predictions in Postgres, and distribute committed events to regional WebSocket nodes through a broker. Redis pub/sub can distribute live notices, with durable replay filling any gaps. Transactional outbox publication would cover a crash between delivery commit and broadcast. Use a cached recent window and jittered reconnects to reduce read load during outages. A worker pool and quota-aware batching would handle model work separately. The local 50-client test verifies the single-process ordering design. Production capacity and latency need measurement on the deployed URL.
