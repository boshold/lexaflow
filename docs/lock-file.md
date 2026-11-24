# Lock file

This page covers the lock file that records which messages are translated and current, its Git merge driver and recovery files.

Grouped lock v8 records one state per emitted runtime message and target locale. A Vue pipe string counts once, even when it has several plural forms. A GroupId is canonical JSON `[namespace, typedRuntimeKey]`; string keys and numeric array indices remain distinct. Hashes are portable SHA-256 values, independent of checkout paths.

```json
{
  "version": 8,
  "revision": 1,
  "groups": {
    "[\"common\",[\"nav\",\"home\"]]": {"targets":{"en":{"valueHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","inputHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","origin":"machine"}}},
    "~": null
  }
}
```

Each target state holds `valueHash`, `inputHash`, and `origin: 'machine' | 'human' | 'baseline'`, plus optional `count` and policy-bound `reviewed` memory. There is no entry-wide source hash, adopted list, or outdated list. Source changes and adoption in one locale never clear another locale's state. The sorted one-group-per-line layout, `"~": null` sentinel, trailing newline, and lack of timestamps keep unchanged bytes stable. Changed project transactions advance `revision`; no-op runs do not.

Register the Git merge driver once per clone from the project root:

```sh
pnpm exec lexaflow lock setup-git
```

It adds `<lock file> merge=lexaflow` to `.gitattributes` and sets the local driver to `pnpm exec lexaflow lock merge-driver %O %A %B`. `--command '<command>'` overrides the invocation. Commit `.gitattributes`; local Git configuration is not shared. `init` performs the same setup in a Git repository.

The driver merges complete group/locale states. Disjoint locale changes can merge; divergent changes to the same target state conflict rather than combine incompatible provenance. It retains ours for conflicts, prints their IDs, and exits 1 with valid JSON for inspection. A changed merge uses the maximum applicable input revision plus one; a no-op keeps destination bytes and revision. Inspect output and lock together, then use status/QA and resolve the conflict deliberately. Text merging remains Git's fallback without the driver.

All older locks, including entry-based v6 and v7, are refused. There is no automatic converter or reset. Back up matching package/config/source/output/lock files, validate offline independently of the old lock, then explicitly `adopt --reset-lock --locales <targets>` as described in the [migration guide](migration.md). Never delete a lock merely because a command cannot read it.

Writes use scoped local writer guards and recoverable output/lock journals. Interrupted work can require recovery before another mutation; preserve recovery evidence. Read-only commands do not repair it. Recovery targets process interruption on supported local filesystems, not unconditional power-loss survival, network filesystems, or atomic writes across arbitrary applications.

Existing projects should ignore exactly these private artifacts; `init` and `lock setup-git` add them explicitly:

```gitignore
*.lexaflow-transaction.json
*.lexaflow-transaction.json.*.stage
*.lexaflow-????????-????-????-????-????????????.stage
*.lexaflow-????????-????-????-????-????????????.backup
*.lexaflow-write/
*.lexaflow-write.????????-????-????-????-????????????.stage
.lexaflow-calibration.json
.lexaflow-batch.json
```

Keep the normal translation lock and source/output artifacts tracked. Ignoring recovery files is not permission to delete them during recovery.
## Downgrading from 0.11 to 0.10.1

0.11 reads existing v8 locks. With `ai.reviewMeaning: true`, a review that withholds an existing translation can add a `meaningConflict` field to its target state. The 0.10.1 lock parser rejects that field. To roll back, restore the lock and catalogs together from the same pre-upgrade commit before running the older CLI.
