# Pinned Nuxt consumer

Synthetic fixture for Nuxt 4.5.1, Nuxt i18n 10.2.3, Vue 3.5.40 and Vue i18n/message compiler 11.1.11. The product compiler stays at 11.4.23; the separate workspace oracle uses Vue 3.5.45 and i18n/compiler 11.4.23. Tests resolve the compiler from both the actual build plugin and rendering runtime.

The installed Lexaflow Nuxt module is enabled with provider opt-ins off by default. The installed CLI prepares healthy locale resources from the three JSON5 sources with a deterministic fake adapter. Separate lifecycle and browser cases verify offline defaults, explicit build/watch opt-ins and bounded shutdown. Expected strings are independent fixture data, not calls to the helper under test.

## Setup and execution

Build products and prepare their frozen tarballs using the registered `setup:consumer` task, then run:

```sh
PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false pnpm exec node tests/consumers/nuxt/setup.ts
PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false pnpm exec node tests/consumers/nuxt/run.ts
```

Setup installs the committed graph with `--frozen-lockfile`; only current local tarball integrity changes. The outer runner hosts the registered consumer task in an owned private TestRunner runtime. It starts the named loopback SSR service and proves application/session/daemon cleanup. No `TestRunner up` command, production credential, vendor generation or external test request is used. Direct Vitest invocation needs this owned service context.

The pnpm flags matter with a synthetic HOME: pnpm 12's default pre-run verification can try installing dependencies even during `exec`. Test execution uses the prepared pinned executable and disables that repair path; dependency identities are checked explicitly instead.

## Runtime cases

- Shared files precede workshop files, so the workshop overlay wins. Root/shared, modified and quoted links render after composition.
- English account messages exist on disk but are excluded from its locale file list. The initial English SSR page therefore uses Polish account fallback. Browser tests activate the client control, verify the merged English account messages and inspect actual lazy-resource requests.
- `en-GB` has only its region message. Default fallback resources explicitly preload Polish and English; the implicit English parent must win before the Polish-first default order. Nuxt 10.2.3 does not establish that availability merely because the English file exists on disk.
- Actual `t`, named `i18n-t` slots/plural props and `tm` followed by `rt` exercise literals, repeated interpolation, gender/count variants and nested dense arrays. Count vectors are 0, 1, 2, 5, 22, 0.5 and 1.5, with matching CLDR/decimal rules and custom `amount` variables.
- Default HTML source rejection is typed and happens before provider construction or artifacts. Explicit `validation.htmlMessages:'allow'` is paired with Nuxt `strictMessage:false` and `escapeHtml:false`, then genuinely prerendered. An intentionally corrupted raw target is rejected by offline validation without changing its bytes or lock.

## Grammar differences

The unchanged strings `@:product\nweiter` and `@:product\tweiter` render empty with 11.1.11, while 11.4.23 renders `Paper` followed by the original whitespace and text. Both compile without an error. These shorthand forms are not a supported common-case guarantee for the older consumer. Ordinary quoted links are covered separately.

For malformed `{name`, both compilers report error 7. The older runtime returns the literal string; the newer runtime throws. The product's mandatory message gate still rejects malformed existing targets, including raw values. The tests keep these outcomes separate instead of replacing whitespace or upgrading the consumer.

The consumer suite verifies SSR, hydration, reactive count/locale changes, interactive lazy loading and development watch behavior. Its held-request close case explicitly awaits public `nuxt.close()` before OS termination, proving drain and target preservation. The pinned stock Nuxt CLI/Listhen signal handlers do not await close hooks; runner signal cleanup is a separate physical-process check.
