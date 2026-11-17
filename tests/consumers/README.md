# Installed consumer checks

These checks install current library, CLI and Nuxt tarballs into separate API-only and synthetic subscription workspaces. Every internal dependency must resolve to the current artifact, with matching manifest and dist hashes.

Build and prepare frozen fixtures through TestRunner:

```sh
TestRunner run setup:consumer --no-start
```

Setup may fetch public dependencies. It preserves committed external snapshots and updates only local tarball integrities before frozen installation. A changed product dependency needs an explicit fixture-lock change; setup never resolves a new external graph.

Run installed contracts with hosted Node sockets denied:

```sh
TestRunner run test:consumer --no-start
```

Child processes use synthetic homes and reject dependency resolution outside their installed workspace. Claude and Codex packages are closed test doubles; the Codex companion is a local Node executable. These checks prove installed loading and workflows, not vendor generation or an OS network sandbox.

Generated installs, tarballs, compiler traces and execution evidence stay in `.work/`. Runtime projects use unique directories and are removed after the suite. Nuxt dev/SSR services are registered for later consumer checks and do not start automatically. Other Node majors and genuine Nuxt/browser rendering have separate gates.
