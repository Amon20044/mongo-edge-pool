# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 1.x | Yes |
| Earlier versions | No |

## Report a vulnerability

Do not open a public issue for a security problem.

Report it privately through
[GitHub private vulnerability reporting](https://github.com/Amon20044/mongo-edge-pool/security/advisories/new).
Include:

- The version you use.
- What an attacker can do, and under which conditions.
- The steps to reproduce it, or a proof of concept.

You will receive an answer within seven days. After the problem is confirmed, a fix is released as
soon as possible, and a security advisory credits you unless you prefer otherwise.

## Scope

mongo-edge-pool routes requests and manages a database client. It does not handle authentication,
authorization, or input validation for your API. Problems in those areas belong to your application.
Problems in the MongoDB driver or Cloudflare Workers belong to those projects.

Keep your connection string in a
[Wrangler secret](https://developers.cloudflare.com/workers/configuration/secrets/), never in
`wrangler.jsonc` or in source code.
