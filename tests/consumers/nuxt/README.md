# Pinned Nuxt consumer

Synthetic fixture for Nuxt 4.6.4, Nuxt i18n 10.2.3, Vue 3.5.45 and Vue i18n/message compiler 11.4.22. The product compiler stays at 11.4.23; the separate workspace oracle uses Vue 3.5.46 and i18n/compiler 11.4.23. Tests resolve the compiler from both the actual build plugin and rendering runtime.

The installed Lexaflow Nuxt module is enabled with provider opt-ins off by default. The installed CLI prepares healthy locale resources from the three JSON5 sources with a deterministic fake adapter. Separate lifecycle and browser cases verify offline defaults, explicit build/watch opt-ins and bounded shutdown. Expected strings are independent fixture data, not calls to the helper under test.

## Setup and execution

Run the packed consumer suite from the repository root on Node 24.15.0 or later on Node 24, or on Node 26.

```sh
pnpm test:consumer:prepare
pnpm test:consumer:ci
```

Preparation uses the frozen lockfile and replaces local tarballs with the current build. The suite blocks external Node network requests and starts the Nuxt servers on loopback.

## Runtime cases

- Shared files precede workshop files, so the workshop overlay wins. Root/shared, modified and quoted links render after composition.
- English account messages exist on disk but are excluded from its locale file list. The initial English SSR page therefore uses Polish account fallback. Browser tests activate the client control, verify the merged English account messages and inspect actual lazy-resource requests.
- `en-GB` has only its region message. Default fallback resources explicitly preload Polish and English; the implicit English parent must win before the Polish-first default order. Nuxt 10.2.3 does not establish that availability merely because the English file exists on disk.
- Actual `t`, named `i18n-t` slots/plural props and `tm` followed by `rt` exercise literals, repeated interpolation, gender/count variants and nested dense arrays. Count vectors are 0, 1, 2, 5, 22, 0.5 and 1.5, with matching CLDR/decimal rules and custom `amount` variables.
- Default HTML source rejection is typed and happens before provider construction or artifacts. Explicit `validation.htmlMessages:'allow'` is paired with Nuxt `strictMessage:false` and `escapeHtml:false`, then genuinely prerendered. An intentionally corrupted raw target is rejected by offline validation without changing its bytes or lock.

## Grammar differences

Both profiles preserve the newline and tab after a link. Both reject the malformed `{name` message. The tests check exact output and keep ordinary quoted links covered.

The consumer suite verifies SSR, hydration, reactive count/locale changes, interactive lazy loading and development watch behavior. Its held-request close case explicitly awaits public `nuxt.close()` before OS termination, proving drain and target preservation. The pinned stock Nuxt CLI/Listhen signal handlers do not await close hooks; runner signal cleanup is a separate physical-process check.
