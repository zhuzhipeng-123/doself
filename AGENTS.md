# DoSelf development guide

DoSelf is a local-first Windows workspace for personal automation and agent tasks. Use TypeScript, Node.js and SQLite for the host, and Python for the reading feed CLI.

- Shared types live in `src/contracts`. The kernel owns plugin lifecycle, Control owns task state, and adapters wrap external services. Add business behavior under `plugins`.
- Use public contracts across layers. Keep task revisions, run transitions and their required evidence in the same short SQLite transaction.
- Keep native runtimes and external accounts opt-in. Use temporary databases and synthetic fixtures for tests.
- Reading account imports keep the public article link and save the account and article in one transaction. Directory searches use local data. Model routing freezes the authorized choice for each execution. Releasing a candidate under an active evolution plan requires an independent evaluation and Studio approval.
- Run `npm run typecheck`, `npm run build` and affected tests. Browser changes use `npm run test:e2e`.
- Keep local data, account credentials, session state and generated evidence outside version control.
