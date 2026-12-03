---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The spec (`spec/`) and the solution plan came from the owner's design work; the handlers, migration, entry point, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: tests that start the service exactly as `npm start` builds it (`startService` with the same settings, in test mode so a local token issuer can be trusted) on an embedded PostgreSQL 18, and call it through the MCP SDK's own client and connect-es clients (Connect JSON, Connect binary, gRPC-Web) with real signed tokens. They cover every operation, both roles, callers with no token or a stranger's token, the switched-off surfaces, simultaneous adds of one title, paging, status filters, the lifecycle, each declared error's Connect code, that the committed contract is what the generator writes, and `npm start` in its own process in production mode.
- What doesn't: no human code review, no security audit, no load test, no run against a real Auth0 tenant or its tokens, no deployment anywhere (Cloud Run included), and no script or chat client other than the SDK clients in the tests.
