# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

## 1.0.0 - 2026-12-07

### Added

- `createPool`: routes requests from a Worker into a pool of Durable Objects. It fills `pool-0` first,
  overflows to the next object only while earlier objects report they are busy, and retries a refused
  request on the next object.
- `createPoolHost`: owns the database client in a Durable Object, refuses requests above
  `maxInFlight` before they run, and closes the client after `idleMs` without work so the object can
  hibernate.
- `readPoolConfig`: reads and validates `POOL_*` variables, and never throws.
- `edgeClientOptions`: `MongoClient` options for a client owned by a Durable Object.
- `Server-Timing` entries: `edge`, `overflow`, `object`, and `queue`.
- Building blocks: `createOverflowRouter`, `routeWithOverflow`, `createIdleShutdown`,
  `createConnection`, and header helpers.
- `mongo-edge-pool/admission`: priority lanes, an adaptive limit, operations budgets, an executor
  router, and a global budget leased from a coordinator object.
- TypeScript declarations for both entry points.
- An example Worker, integration tests against a real MongoDB server, and documentation.

### Changed

- The admission module moved to `mongo-edge-pool/admission`, and the default `rating` lane is now
  named `batch`.

### Fixed

- A request waiting in an admission queue keeps a Node.js process alive until it is granted or
  refused. Its timeout timer was unreferenced, so a process could exit with the request still
  waiting.

## 0.1.0

- Admission control and leased capacity for MongoDB on Workers.
