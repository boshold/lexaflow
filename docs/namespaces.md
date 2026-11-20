# Namespaces and file layout

This page covers how source files map to namespaces and output files.

Each source file is one namespace. Runtime GroupIds carry namespace and typed key path, for example `["shop",["cart","title"]]`, so one lock file serves every namespace of a config. Namespace names do not automatically become Vue message prefixes.

By default the namespace is the file basename (`locales/source/common.json` is `common`), and `output.namespaceMode` picks one of two output layouts:

| `namespaceMode` | Output path pattern |
| --- | --- |
| `merge` (default) | `{outputDir}/{locale}.json`, all namespaces in one file per locale |
| `separate` | `{outputDir}/{locale}/{namespace}.json` |

`output.path` sets the pattern directly and overrides `namespaceMode`. Placeholders: `{outputDir}`, `{namespace}`, `{locale}` (required). A path segment that is only placeholders and comes out empty is dropped, so the root namespace (empty name) of `{outputDir}/{namespace}/{locale}.json` is written to `{outputDir}/{locale}.json`.

For one folder per namespace, also name namespaces by folder with `source.path` (placeholders `{namespace}` and `{locale}`, the source locale). The pattern is relative to the working directory, like `sourceFiles`. `{namespace}` matches exactly one path segment; nested folders such as `admin/users` are not supported. A file directly in the folder is the root namespace:

```ts
export default defineConfig({
  sourceLocale: 'de',
  targetLocales: ['en', 'fr'],
  sourceFiles: ['i18n/source/**/de.json5'],
  source: { path: 'i18n/source/{namespace}/{locale}.json5' },
  outputDir: 'i18n/locales',
  output: { path: '{outputDir}/{namespace}/{locale}.json' },
  // ...
})
```

```
i18n/source/de.json5         ->  i18n/locales/en.json         (root namespace)
i18n/source/admin/de.json5   ->  i18n/locales/admin/en.json
i18n/source/shop/de.json5    ->  i18n/locales/shop/en.json
```

All namespaces go through one run: one request set per locale, one usage summary, and `--max-cost` applies to the total. `sourceFiles` still selects the files; a selected file that does not match `source.path` is an error, and so are two files with the same namespace (for example several `de.json5` without `source.path`). When several namespaces share one output file (`merge`), their keys are written together; `validation.crossFileCollisions` warns about keys defined in more than one of them.

## Moving from one config per namespace

Namespace changes also change GroupIds. For supported v8 input locks, merge complete states under explicit replacement namespaces:

```sh
pnpm exec lexaflow lock merge i18n/main.lock.json= i18n/admin.lock.json=admin i18n/shop.lock.json=shop --dry
pnpm exec lexaflow lock merge i18n/main.lock.json= i18n/admin.lock.json=admin i18n/shop.lock.json=shop
```

Each source should contain one intended namespace; remapping several source namespaces to the same destination can conflict. Existing destination states are kept and conflicts reported. No-op merges leave bytes and revision unchanged. Merge never converts v6/v7 state or combines fields from incompatible target fingerprints.

Alternatively, inspect current output and explicitly adopt it under the new config. That accepts current wording for current input and loses historical provenance. Keep a matched local snapshot until validation is complete; follow the [migration guide](migration.md) for legacy rebuilds rather than deleting old configs or locks.
