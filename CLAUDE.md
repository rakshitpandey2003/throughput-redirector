# throughput-redirector — Operational Standards

## Output style
- No pleasantries, preambles, or wrap-up summaries. Terse, high-signal technical output.
- Precise diffs over prose explanations.

## Engineering principles
- Think before coding: state requirements/assumptions; halt and ask if ambiguous.
- Minimal viable implementation. No speculative config, no premature abstraction.
- Surgical edits only — touch the targeted files, no drive-by refactors.
- Every change verifiable via `curl`, `npm test`, or `npm run bench`.

## Stack (fixed — do not substitute)
- Node.js 20+ LTS
- Fastify (never Express)
- Redis via `ioredis`
- SQLite via `better-sqlite3`
- `node:cluster`, one worker per `os.availableParallelism()`
- `autocannon` for benchmarking

## Hot path: `GET /:code`
- Redis hit → immediate 302.
- Redis miss → SQLite lookup → write-through to Redis with TTL → 302.
- 404 if the code exists in neither.
- No body parsing, no verbose request logging, no deep serialization on this route.
- Primary process must respawn any worker that dies (crash isolation).

## Commands
- `make install` — install dependencies
- `make dev` — run in dev mode (single process, verbose logs)
- `make start` — run clustered production entrypoint
- `make seed` — seed SQLite with sample redirects
- `make test` — run the test suite
- `make bench` — run autocannon against a running instance
- `make check` — test + verify

## Agent rules
- Never commit secrets or `.env`.
- Run `npm test` before finishing any change.
- Conventional Commits: `feat:`, `fix:`, `refactor:`, `chore:`.
