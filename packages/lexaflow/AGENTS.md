# Set up lexaflow with a coding agent

Paste these instructions into your coding agent to set up LexaFlow in an existing project.

```text
Set up lexaflow in this project. lexaflow translates i18n source files (JSON, JSON5, YAML) into vue-i18n, nuxt-i18n or i18next JSON with an AI provider or DeepL. Documentation: https://github.com/kboshold/lexaflow#readme

Rules for the whole task:
- Never print, log, or commit an API key or package token. Do not read .env files. Refer to keys only through environment variable names.
- Do not run a command that sends text to a translation provider before I agree to the estimate.
- Do not use --force, --reset-lock, --prune or --human-edits replace unless I ask for it.
- Run the CLI through the project's package manager: "pnpm exec lexaflow", "npx lexaflow", "yarn lexaflow" or "bunx lexaflow". Below, "lexaflow" means that command.

1. Check the environment.
   - Run "node --version". lexaflow needs Node.js ^22.22.0, ^24.11.0 or >=26.0.0. If the version does not match, stop and tell me.
   - Find the package manager from the lock file (pnpm-lock.yaml, package-lock.json, yarn.lock, bun.lock or bun.lockb) or the "packageManager" field in package.json.

2. Configure the package registry. The packages are on the npm registry under the @bosdev scope.
   - Add the scoped registry to the project's .npmrc:
   - Add the token reference to the user-level ~/.npmrc. Preserve existing settings:
   - If the package manager uses a different config, use its project-level registry and user-level auth settings. Ask me to set NODE_AUTH_TOKEN to a GitHub classic personal access token with read:packages access.

3. Install the packages as dev dependencies, for example "pnpm add -D @bosdev/lexaflow @bosdev/lexaflow-library". For a Nuxt project, ask whether I also want the Nuxt module @bosdev/lexaflow-nuxt.

4. Run "lexaflow init". It creates lexaflow.config.ts and, if missing, the example locales/source/common.json, adds ignore entries to .gitignore and registers the lock merge driver in a git repository. It stops if any lexaflow.config.* file already exists (for example lexaflow.config.mts or .json); then edit the existing config instead.

5. Find the i18n setup and edit lexaflow.config.ts.
   - outputFormat: "nuxt-i18n" if package.json has @nuxtjs/i18n, "vue-i18n" if it has vue-i18n, "i18next" if it has i18next or react-i18next. init already guessed it; check the guess.
   - Find the existing locale files (for example locales/, i18n/locales/, src/locales/, public/locales/) and the locale the team writes in. Ask me if the source locale is not clear.
   - Set sourceLocale, targetLocales (all other locales), sourceFiles (globs of the lexaflow source files) and outputDir.
   - Output paths: by default all namespaces of a locale go to {outputDir}/{locale}.json. Use output.namespaceMode: 'separate' for {outputDir}/{locale}/{namespace}.json, or output.path for another pattern, so that the outputs are the files the app already loads. Each source file is one namespace, named after its basename.
   - Placeholders in source files use {{name}} by default. lexaflow writes {name} for vue-i18n and nuxt-i18n output.

6. Create the source files.
   - Use a string directly for a plain message, even inside a nested object: "nav": { "home": "Home" }. Use $value when the same message object also has metadata or variants.
   - If the project already has runtime files for the source locale, convert each one into a source file: "lexaflow import --format <outputFormat> --input <runtime file> --output <source file> --locale <sourceLocale>". Then delete the example locales/source/common.json if it is not used.
   - If there are no locale files yet, keep or adapt the example source file.
   - Run "lexaflow validate" and fix all errors.

7. Keep existing translations. Do not translate them again.
   - Run "lexaflow status" to see present, missing and untracked values per locale.
   - Ask me whether the existing translations were written by people or by a machine. Add locales that people write and maintain to handWrittenLocales in the config.
   - Run "lexaflow adopt --locales <list> --dry" for the locales that already have translations, show me the counts, then run it without --dry. Add "--origin machine" for machine-made locales, so they are retranslated when the source changes; never for hand-written locales. adopt only updates the lock file and never changes wording.

8. Configure the provider I name. If I did not name one, ask.
   - init wrote adapter: 'deepl' and a commented-out ai block. For an AI provider, set adapter: 'ai' and ai: { provider: '<name>', apiKey: '$<VARIABLE>' } (uncomment the block and set provider, or replace it). Names and variables: anthropic ANTHROPIC_API_KEY, openai OPENAI_API_KEY, google GOOGLE_AI_TOKEN, mistral MISTRAL_AI_TOKEN. For claude-code or codex there is no key: install @anthropic-ai/claude-agent-sdk or @openai/codex-sdk as a dev dependency and ask me to log in to the Claude Code or Codex CLI. These two are experimental and only for local use.
   - DeepL: set adapter: 'deepl' and deepl: { apiKey: '$DEEPL_API_KEY' }.
   - Ask me to set the variable in my shell or in a .env file in the project root. Check that .env is listed in .gitignore before I put a key there. Remove the deepl block from the config if another provider is used.

9. Estimate the cost. Run "lexaflow translate --dry --non-interactive". It sends nothing and writes nothing. Show me the pending counts and the Estimate table. If no Estimate table is printed, the provider is not selected: check ai.provider. Ask me whether to continue and what budget to use.

10. Translate only after I agree: "lexaflow translate --non-interactive --max-cost <usd>". Exit code 4 means a budget, quota or plan limit stopped the run; completed translations are saved and the same command continues later. Exit code 1 means some values failed; show me the errors.

11. Check the result.
   - "lexaflow qa": offline checks of the output against the source. Exit code 1 means errors. Show me the summary.
   - "lexaflow validate": config, source and output structure.
   - "lexaflow translate --check": exit code 3 means work is still pending.

12. Summarise for me: the files you created or changed (config, .npmrc, .gitignore, .gitattributes, source files, output files, .lexaflow-lock.json), the locales and how many values were adopted and translated, the estimated and reported cost, the qa findings, and anything I still need to do. Remind me to commit lexaflow.config.ts, the source files, the output files, .lexaflow-lock.json and .gitattributes, and not to commit lexaflow.config.local.* or .env.
```
