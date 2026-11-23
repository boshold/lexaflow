Run the installed Lexaflow and fixture comparison without hosted provider calls:

```bash
pnpm exec TestRunner run test:compat --no-start
```

Prepare dependencies separately. Build Lexaflow and run `pnpm test:consumer:setup` for its current tarballs, then follow [fixture setup](workspaces/fixture/README.md). Execution never installs dependencies. The underlying command is `pnpm exec vitest run --config tests/compat/vitest.config.ts`; declarations can be checked with `pnpm exec tsc --project tests/compat/tsconfig.json`.

The runner reuses `fixtures/manifest.json` and its synthetic inputs. Every manifest case has an executed subset or an explicit unsupported disposition. This does not mean every assertion in each scenario has been compared. Runtime checks use the installed standalone Vue i18n 11.4.23 profile and typed `tm`/`rt` paths. Nuxt's separate 11.1.11 browser profile is covered by the consumer suite.

Both tools use a source-echo fake. Lexaflow invokes its packed SDK and installed CLI through a custom config adapter. fixture invokes its published SDK with `createProvider` injection and its installed CLI through a real `openai-compatible` loopback endpoint. These boundaries are recorded separately; the comparison establishes no vendor transport or linguistic quality result. Missing usage stays null, and no assessment or score is invented.

`artifacts/offline/results.json` references schema-validated per-case evidence, source hashes, exact versions, raw reports and exits, output snapshots and file hash changes. Fresh run directories prevent prior tool state from affecting a result. The shared offline cell permits at most 20 fake requests in ten minutes; paid execution later requires the separate durable budget guard. Subprocesses use synthetic homes and the existing socket guard. Hosted API and subscription transports are refused even when a fixture requests live calls. Only declared loopback ports are allowed. This is a Node network boundary, not an operating-system firewall.

Current observations distinguish test infrastructure success from product contract failures:

| Case | Observation |
| --- | --- |
| Syntax, links, leading-zero pipes, gender resource paths | Both installed surfaces retain the tested messages and render the shared expected values. |
| Dense recursive arrays | Lexaflow preserves arrays and numeric object keys; fixture's Vue JSON reader rejects arrays before provider dispatch. |
| Null source leaf | Lexaflow rejects it; fixture silently skips it. Both leave the empty target unchanged. |
| Strict missing-only | Lexaflow preserves present invalid, empty, unknown and edited values while adding absence. fixture has no equivalent mode and remains unsupported. |
| Incremental human preservation | Both preserve existing wording and add missing content. Lexaflow retains protected pending work and CLI exit 1; a passing preservation assertion does not turn that command into a CI success. |
| Raw malformed source | The corpus exposed auto-escaping of `Broken {` in the original comparison at `50ffe63`. The corrected producer retains raw syntax, and the gate explicitly rejects a dangling brace that both tested compiler versions silently drop. Both installed surfaces now refuse before provider dispatch or output/state writes. Separate positive regressions preserve raw placeholders, links, literals, plurals and gender variants. |
| Metadata directives | Lexaflow's JSON projection is exercised. fixture has no mapping for those directives; unsupported does not mean silently dropping guidance. Native JSON5/YAML preservation is not measured by this projection. |
| Recovery, review-policy and historical internal fixtures | No neutral translation-adapter operation exists here. Their explicit unsupported rows are not product passes; separate phase tests cover Lexaflow's contracts. |

Provider refusals and invalid responses preserve existing output. SDK cancellation aborts after the fake provider is entered. The SDK signal fixture is not presented as a CLI OS-signal test. Exact wire faults differ between the injected SDK and CLI transports and are retained in the adapter evidence. Compiler whitespace edge cases, custom CLDR overrides, full review-memory workflows and lazy application composition remain outside this translation-adapter subset.

fixture's package integrities, supplied commit/tree fingerprint, retained MIT notice and the absence of a registry `gitHead` are recorded in [provenance.json](workspaces/fixture/provenance.json). Matching versions do not establish byte-equivalence with the raw source commit. Tests recompute the pinned fingerprint and verify the raw tree remains unchanged. Customer files and the raw reference are never execution directories.
