# Contributing

Issues and pull requests are welcome.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the change.
- Every rule lives in `src/desk.ts`. A new rule needs a test, and a row in `docs/rules.md` that points to it.

## Run the checks

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test     # 55 tests, no API key
pnpm demo     # the story in the terminal, no API key
```

## Changing a result

The numbers in the README come from `results/simulation.json`. If a change affects them, run `pnpm simulate`, commit the new file, and update the README from it.
