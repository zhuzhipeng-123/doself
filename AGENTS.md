# DoSelf development guide

DoSelf is a local-first Windows workspace for personal automation and agent tasks. Use TypeScript, Node.js and SQLite for the host, and Python for the reading feed CLI.

- Shared types live in `src/contracts`. The kernel owns plugin lifecycle, Control owns task state, and adapters wrap external services. Add business behavior under `plugins`.
- Use public contracts across layers. Keep task revisions, run transitions and their required evidence in the same short SQLite transaction.
- Keep native runtimes and external accounts opt-in. Use temporary databases and synthetic fixtures for tests.
- Run `npm run typecheck`, `npm run build` and affected tests. Browser changes use `npm run test:e2e`.
- Keep local data, account credentials, session state and generated evidence outside version control.
