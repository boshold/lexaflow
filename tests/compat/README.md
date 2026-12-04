Run offline compatibility checks with `pnpm test:compat:ci`.

To test the installed CLI and library that consumers receive:

```sh
pnpm build
pnpm test:consumer:setup
pnpm exec vitest run --config tests/compat/vitest.config.ts
```

The correctness suite uses a fake provider. It records versions, results and file changes in `artifacts/offline/`.
