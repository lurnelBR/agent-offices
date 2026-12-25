# Contributing

## Setup

Node ≥ 18, nothing to install (zero dependencies, no build step):

```bash
npm test     # node:test suite — must pass before and after your change
npm start    # demo at http://127.0.0.1:4173/examples/demo/
npm run bridge
```

Please don't add a dependency (runtime or dev) without discussing it in an
issue first — "clone and run" is a feature of this project.

## Ground rules

- Keep the core (`src/core/`) free of I/O and framework imports. State
  transitions mutate the building object in place; validate inputs before
  mutating so a rejected call leaves state untouched.
- New runtime support = a new file in `src/adapters/`. The HTTP bridge
  client implements the full interface documented in
  `src/adapters/index.js`; an in-process connected agent (like
  `connectClaudeAgent`) is intentionally narrower — say which shape yours
  is in its header comment. Don't special-case runtimes in core.
- Every behavior change ships with a `node:test` case in `test/`.
- Docs are part of the change: if behavior, env vars, or the bridge
  contract change, update `README.md` / `docs/ARCHITECTURE.md` in the
  same PR. A feature that only exists in a doc is a bug.
- No secrets, personal data, or third-party art without a redistribution
  license in commits. Keys come from the environment, always.
- Small PRs, one concern each. Explain the user-visible change first.

## Security issues

Don't open a public issue with exploit details — see `SECURITY.md`.
