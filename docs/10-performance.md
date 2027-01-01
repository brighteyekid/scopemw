---
title: Performance
description: What the guard costs for each query, and how to measure it yourself.
---

The guard adds about 5 µs to a Prisma query. A query to a database on the network usually takes hundreds of microseconds or more.

| Step                                      | Median | 95th percentile | 99th percentile |
| ----------------------------------------- | ------ | --------------- | --------------- |
| Read the current tenant                   | 10 ns  | 15 ns           | 64 ns           |
| Check and scope a `where` with four `OR`s | 0.9 µs | 1.1 µs          | 1.4 µs          |
| The whole Prisma guard                    | 5.0 µs | 6.1 µs          | 9.7 µs          |

Measured over 100,000 runs on Node.js 22 and Linux x64, without the database.

## Extra queries

Most queries stay a single query. These add one or more lookups on Prisma:

- a write that sets a raw foreign key to a scoped model
- a `cursor`
- a nested `set` or to-one `upsert`

Drizzle checks foreign keys inside the write itself.

## Size

The package is about 30 KB packed and has no runtime dependencies.

## Measure it yourself

```bash
git clone https://github.com/brighteyekid/scopemw
cd scopemw
npm install
npm run bench          # time for each step
npm run bench:compare  # attacks on a real database
```

CI fails if a step becomes too slow or the package grows past 32 KiB.
