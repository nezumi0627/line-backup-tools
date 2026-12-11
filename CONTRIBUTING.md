# Contributing

Thanks for helping improve line-backup-tools. Keep changes small and protect account and archive data throughout development.

## Development setup

Requirements: Windows 10 or 11, Bun 1.x, and Python 3 for the iOS-backup tools.

```powershell
bun install --frozen-lockfile
bun test src
```

There is no separate build, lint, or typecheck script configured yet. Do not claim those checks pass unless they are added and run.

## Change guidelines

- Never add real credentials, LINE tokens, PINs, MIDs, message text, user screenshots, SQLite archives, media, or device backups to commits or tests. Use synthetic fixtures.
- Do not send messages, create groups, alter friends, or otherwise mutate a real LINE account for testing. Prefer offline tests and mocked API responses.
- Keep API calls sequential and bounded. Honor timeouts and stop on authentication, rate-limit, verification, or access-denied responses.
- Keep backup data local and plaintext-data risks explicit in user-facing documentation.
- Changes to the vendored protocol or type packages must preserve their origin, version, and applicable license notices. Do not assume that a package marked `private` has permission for redistribution.
- Update both English and Japanese user documentation when changing commands, data storage, limitations, or safety behavior.

## Before sharing a change

1. Review `git diff --check` and `git status --short`.
2. Run `bun test src` when changing application behavior; never use a real LINE account for test traffic.
3. Confirm that no generated `credentials/`, `archives/`, `*.sqlite*`, `*.media/`, `.env*`, or local log files are included.
4. Do not publish or redistribute this repository until its license and third-party rights are confirmed (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
