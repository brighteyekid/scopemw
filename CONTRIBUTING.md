# Contributing to scopemw

Thanks for helping. For anything larger than a small fix, please open an issue first so we can agree on the approach. Report ways around the guard [privately](https://github.com/brighteyekid/scopemw/security/advisories/new).

## Set up

You need Node.js 22 or later.

```bash
git clone https://github.com/brighteyekid/scopemw
cd scopemw
npm install
npm test
```

The PostgreSQL tests are skipped unless `DATABASE_URL` is set:

```bash
docker run -d -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test
```

## Repository layout

| Path       | Contents                                                        |
| ---------- | --------------------------------------------------------------- |
| `src`      | The library                                                     |
| `tests`    | Unit tests, and integration tests on real databases             |
| `docs`     | Documentation, published on the website                         |
| `website`  | scopemw.vercel.app, built with Next.js (it has its own install) |
| `examples` | Example apps                                                    |
| `bench`    | Benchmarks and the attack comparison                            |

## Commands

| Command                        | What it does                         |
| ------------------------------ | ------------------------------------ |
| `npm test`                     | Run all tests                        |
| `npm run typecheck`            | Check types                          |
| `npm run lint`                 | Check code style                     |
| `npm run format`               | Fix code style                       |
| `npm run smoke`                | Install and check the packed package |
| `npm run bench`                | Measure the time for each step       |
| `npm run bench:compare`        | Run the attacks on a real database   |
| `npm run dev --prefix website` | Run the website locally              |

## Website deployment

Vercel builds the static site in `website` and deploys `main`. `vercel.json` names a static framework (`eleventy`) on purpose: without one, Vercel sees Express in the development dependencies, treats the site as a server and answers unknown URLs with the home page.

## Pull requests

- Add a test that fails without your change. For a bypass, use a real database.
- Update `docs/` if behavior changes, and add an entry to `CHANGELOG.md`.
- The package has no runtime dependencies. Please keep it that way.

CI must pass before a pull request is merged.

## Releasing

For maintainers:

1. Update the version in `package.json` and the heading in `CHANGELOG.md`.
2. Merge to `main`.
3. Push a matching tag: `git tag v0.2.0 && git push origin v0.2.0`.

The Release workflow runs CI, publishes to npm and creates the GitHub release. It uses npm [trusted publishing](https://docs.npmjs.com/trusted-publishers), so the repository holds no npm token.
