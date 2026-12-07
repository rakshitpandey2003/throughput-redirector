# throughput-redirector

A performance-focused URL shortener and redirection service engineered to maximize single-node throughput on the hot `GET /:code` path, backed by a Redis cache-aside layer, SQLite as the source of truth, and native multi-core process clustering. Includes a JSON API for creating and listing short links, a dark-mode dashboard, and an Autocannon-based benchmarking script.

## Architecture

```
                 ┌───────────────┐
 client ───────► │ cluster.js    │  (primary process)
                 │ forks 1 worker│
                 │ per CPU core  │
                 └──────┬────────┘
                        │
              ┌─────────▼─────────┐
              │  Fastify worker   │  (each worker owns its own
              │   (server.js)     │   Redis + SQLite connections)
              └─────────┬─────────┘
                        │
              ┌─────────▼─────────┐
              │ in-process LRU    │  (per worker, 5000 entries,
              │   (cache.js)      │   1 h TTL)
              └──┬─────────────┬──┘
                 │             │
         ┌───────▼──┐     ┌────▼─────┐
         │  Redis   │     │  SQLite  │
         │ (cache)  │     │ (source  │
         │          │     │  of truth)│
         └──────────┘     └──────────┘
```

The primary process (`src/cluster.js`) forks one worker per `os.availableParallelism()` core and **respawns any worker that dies**, so a crash in one worker never takes the whole service down. Each worker independently opens its own SQLite connection (WAL mode) and Redis client, then runs an identical Fastify app.

### The hot path — `GET /:code`

This route is optimized above everything else in the codebase:

1. **In-process LRU hit** → immediate `302`. No network round-trip. Each worker keeps its own LRU (`createMemoryCache` in `src/cache.js`): up to 5000 entries, 1 h TTL (`TTL_SECONDS`), least-recently-used evicted first.
2. **LRU miss, Redis hit** → store in the LRU, then `302`. No SQLite touched.
3. **Redis miss** → look up the code in SQLite → if found, write it through to Redis with a TTL and into the LRU, then `302`.
4. **Not found anywhere** → `404`.

No body parsing, no verbose request logging in production, and no schema-driven serialization run on this route — it does the minimum work possible per request.

## Routes

| Method | Path            | Purpose                                              | Response |
|--------|-----------------|-------------------------------------------------------|----------|
| GET    | `/:code`        | Hot-path redirect (Redis → SQLite → write-through)     | `302` to target, or `404` |
| GET    | `/healthz`      | Liveness check                                         | `200 {ok: true}` |
| POST   | `/api/shorten`  | Create a short link. Body: `{"url": "https://..."}`    | `201 {code, shortUrl}`, or `400 {error}` on an invalid/missing URL |
| GET    | `/api/recent`   | Latest 10 shortened links, newest first                | `200 {items: [{code, target_url, created_at}, ...]}` |
| GET    | `/`             | Dark-mode dashboard (static `public/index.html`)       | `200 text/html` |

`POST /api/shorten` generates a 6-character code with `nanoid`, retries on the rare primary-key collision, stores the row in SQLite, and immediately pre-warms Redis with the same `cache.set(code, target, 'EX', TTL_SECONDS)` call the hot path itself uses — so a freshly created link is served from cache on its very first request.

## Setup & run

Prerequisites: Node.js 20+, Docker (for Redis), and `npm`.

```bash
make install          # npm install
docker compose up -d  # start Redis (in-memory only, no persistence)
make seed             # seed SQLite with a few sample redirects (gh, al, nx)
make dev              # or: make start   (clustered, production-style)
```

Environment variables the server reads (put them in a local `.env` if you want to override anything):

| Var         | Default                        | Meaning |
|-------------|---------------------------------|---------|
| `PORT`      | `3000`                          | HTTP port each worker listens on |
| `DB_PATH`   | `./data/redirects.db`           | SQLite file path |
| `REDIS_URL` | `redis://127.0.0.1:6379`        | Redis connection string |
| `NODE_ENV`  | —                                | `production` disables the Fastify request logger |
| `BENCH_TOKEN` | — | Shared secret for the `X-Bench-Token` header on `POST /api/run-benchmark`; leave it unset and that endpoint stays off |
| `DASHBOARD_ORIGIN` | `*` | Origin allowed to call the API over CORS, e.g. where your dashboard is hosted |

Once running, open **http://localhost:3000/** for the dashboard, or drive it directly:

```bash
curl -X POST localhost:3000/api/shorten \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com"}'
# {"code":"ab12Cd","shortUrl":"http://localhost:3000/ab12Cd"}

curl -I localhost:3000/ab12Cd   # -> 302 to https://example.com/
curl localhost:3000/api/recent  # -> latest 10 links
```

## Schema & migration

The `redirects` table is `code` (primary key), `target_url`, and `created_at` (used to order `/api/recent`). `src/db.js` creates this schema fresh on a new database, and **self-migrates any pre-existing database** that predates the `created_at` column: it checks `PRAGMA table_info` on boot and, if the column is missing, adds it (SQLite doesn't allow a non-constant default like `CURRENT_TIMESTAMP` in `ALTER TABLE ADD COLUMN`, so it's added with a constant default and existing rows are backfilled with the current timestamp in a follow-up `UPDATE`). This is idempotent and safe even when multiple cluster workers race to run it on startup — no manual migration step is required.

## Testing

```bash
make test   # node --test tests/
```

`tests/smoke.test.js` injects fake `db`/`cache` objects into `buildApp()` directly, so the whole suite runs without a real SQLite file or Redis server — useful for CI. It covers the hot path (cache miss → write-through → hit, and 404), `POST /api/shorten` (success, validation failures, and the collision-retry loop via an injectable `generateCode`), and `GET /api/recent`.

## Benchmarking

```bash
make bench   # bash scripts/benchmark.sh [url]
```

Runs `autocannon -c 300 -d 15 -p 10 <url>` against the hot path (defaults to `http://127.0.0.1:3000/gh`, matching the seeded data), using the locally installed `autocannon` binary (falling back to `npx autocannon` if it's ever missing — no global install required). `-c` is concurrent connections, `-d` is duration in seconds, `-p` is HTTP pipelining depth. Override any of them with env vars: `CONNECTIONS`, `DURATION`, `PIPELINING`.

**Before benchmarking**, make sure Redis, the server, and seed data are all up: `docker compose up -d && make seed && make dev` (or `make start`), *then* `make bench`.

Read the output as: `Req/Sec` and `Latency` percentiles are the headline throughput/latency numbers; since autocannon buckets `302` redirects as "non-2xx" by default, a healthy run shows `0 2xx responses` and a large `non-2xx` count — that's expected for a redirect service, not a failure.

## Benchmark Results

Measured on an Apple M4 MacBook Air (10 cores, 16 GB RAM), macOS 26.7.3, Node.js 20.20.2, Redis 8.10.1 installed natively via Homebrew.

```bash
autocannon -c 300 -d 15 -p 10 http://127.0.0.1:3000/gh
autocannon -c 500 -d 15 -p 10 http://127.0.0.1:3000/gh
```

Median throughput across runs: ~136K req/s.

| Connections | p50 latency | p99 latency |
|-------------|-------------|-------------|
| 300         | 21 ms       | 44 ms       |
| 500         | 37 ms       | 59 ms       |

Load generator and server ran on the same machine, so autocannon competes with the workers for CPU; numbers on separate hosts will differ.

## Dashboard

`public/index.html` is a single self-contained page (no build step, no external assets) served at `/`: a URL input that calls `POST /api/shorten` and shows the result with a copy-to-clipboard button, a status badge that polls `/healthz`, and a recent-links table that polls `/api/recent` and refreshes immediately after every successful shorten.

## Docker

`docker-compose.yml` runs **Redis only**, in-memory (`--save "" --appendonly no`, no volumes) — the cache is fully disposable and reconstructible from SQLite by design. SQLite itself stays a local file rather than a container, since `better-sqlite3` needs a natively-compiled binary matched to the host anyway.
