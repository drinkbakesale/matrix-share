# Release rollback

A release is staged from a clean committed source tree, copied with its installed virtualenv dependencies, and recorded in a receipt directory. Staging creates a consistent SQLite backup with `sqlite3.Connection.backup`, checks its integrity, and verifies that both the new and previous interpreters can read it.

Inspect a staged receipt before activation:

```sh
python scripts/reliable_release.py stage \
  --repo /path/to/agent-build-controller-reliable \
  --receipt /path/to/receipts/reliable-YYYYMMDD \
  --cli "$HOME/.local/bin/buildctl" \
  --config "$HOME/.config/agent-build-controller/config.toml" \
  --launch-dir "$HOME/Library/LaunchAgents" \
  --releases "$HOME/.local/share/agent-build-controller/releases"
python scripts/reliable_release.py activate --receipt /path/to/receipts/reliable-YYYYMMDD
```

If activation stops part way, the receipt remains resumable and launch files written before the failure are restored to their pre-switch bytes. Inspect the error, then roll back explicitly:

```sh
python /path/to/receipts/reliable-YYYYMMDD/release.py rollback \
  --receipt /path/to/receipts/reliable-YYYYMMDD
```

Rollback drains workers, pauses new queue work with the `reliable_paused` controller flag, restores the previous executable and launch files, and runs `release-install` using the previous interpreter. It does not restore the old SQLite database. Existing tasks, delivery records, receipts, pending decisions, and newly created rows remain in the current database; this avoids losing work created after activation. The backup is retained in the receipt for forensic recovery and must not be copied over the live database without a separate, deliberate data recovery procedure.

Activation refuses configuration drift after staging. Rollback refuses a changed previous interpreter. It does not recover external effects already published by a release, undo Git ref updates, or repair changes made outside the recorded launch files. With service management enabled, launchd services are stopped and restarted through the recorded plist labels; use `--help` on the receipt script for the available command options.
