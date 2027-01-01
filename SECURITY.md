# Security policy

## Supported versions

| Version | Supported                                              |
| ------- | ------------------------------------------------------ |
| 0.2.x   | Yes                                                    |
| 0.1.0   | No. It has known cross-tenant bypasses; please upgrade |

## Report a vulnerability

Please [report it privately on GitHub](https://github.com/brighteyekid/scopemw/security/advisories/new). Do not open a public issue.

Include the scopemw, Node.js and ORM versions, and the smallest query that shows the problem. We aim to reply within 48 hours, and to have a fix or a plan within 7 days for serious reports.

## In scope

- Reading, changing, creating or deleting another tenant's rows through a scoped client in `enforce` mode
- A tenant that leaks between requests or jobs
- `unsafeBypass()` or `unsafeSwitchTenant()` working without an audit entry, or when it is turned off
- A way to guess another tenant's data from counts, order, cursors or errors

## Out of scope

- User input passed to `sql.raw()`
- Queries on a client that is not wrapped
- A `resolveTenant` that trusts unverified input
- The [documented limits](https://scopemw.vercel.app/docs/security#limits)
