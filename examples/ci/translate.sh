#!/usr/bin/env bash
# Run from the consumer project root; see docs/ci-translation.md.
set -euo pipefail
scope=${1:?Expected pr or all}
case "$scope" in
  pr) locales=(--locales en) ;;
  all) locales=() ;;
  *) exit 2 ;;
esac
: "${LEXAFLOW_MAX_COST:?Set a product admission budget in USD}"
if [[ -e translation-artifact || -L translation-artifact ]]; then
  echo 'Move the previous translation-artifact snapshot before running again' >&2
  exit 2
fi
mkdir translation-artifact
set +e
pnpm exec lexaflow translate --config lexaflow.config.ts \
  --provider ai --ai-provider anthropic --mode missing \
  --human-edits preserve --non-interactive "${locales[@]}" \
  --max-cost "$LEXAFLOW_MAX_COST" --json \
  >translation-artifact/result.json 2>translation-artifact/cli.log
translation_exit=$?
set -e
printf '%s\n' "$translation_exit" >translation-artifact/exit-code
# Keep output and lock together, including adjacent transaction journals/stages.
artifact_exit=0
if [[ -d locales ]]; then cp -a locales translation-artifact/ || artifact_exit=$?; fi
shopt -s nullglob
for path in .lexaflow-lock.json*; do
  cp -a -- "$path" translation-artifact/ || artifact_exit=$?
done
if (( translation_exit != 0 )); then exit "$translation_exit"; fi
exit "$artifact_exit"
