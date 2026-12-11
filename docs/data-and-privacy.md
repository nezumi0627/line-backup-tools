# Data and privacy

This tool collects personal and potentially sensitive information from a LINE account and, optionally, an encrypted Apple device backup. Use it only for an account and data you are authorized to archive. Other people's messages and profiles may be included.

## What is stored

Default data directory on Windows:

```text
%LOCALAPPDATA%\line-backup-tools\
```

Set `LINE_BACKUP_DATA_DIR` to choose another directory. The application creates:

| Path | Contents | Protection |
| --- | --- | --- |
| `credentials/<account-id>.json` | Auth token and protocol state, including E2EE keys | DPAPI CurrentUser protected envelope |
| `archives/<account-id>.sqlite` | Account profile, contacts, chat metadata, messages, coverage, and media metadata | Plaintext SQLite |
| `archives/<account-id>.sqlite.media/` | Downloaded media, profile images, and any preserved encrypted media | Plaintext files, content-addressed |

An iOS import uses a temporary directory under the operating system's temp directory and removes it when import finishes. A forced process termination or system failure may leave temporary files behind; inspect the temp directory if an import is interrupted. Failed requests and coverage details can be stored in the archive; do not assume the database contains only successful results.

The app makes authenticated requests to LINE services and may fetch profile images from LINE's CDN. The viewer itself serves the already-saved archive on loopback and does not call authenticated LINE APIs. No analytics or crash-reporting service is configured by this project.

## Protecting and removing an archive

- Do not commit or upload `credentials`, `archives`, SQLite files, `.media` directories, iOS backups, logs, or screenshots.
- Keep the Windows account protected. DPAPI protection is tied to the Windows user and does not encrypt the message archive or media.
- Stop the viewer and any backup process before moving or deleting data.
- To permanently remove the default local data directory, run this in PowerShell after checking that the path is correct:

```powershell
$dataRoot = Join-Path $env:LOCALAPPDATA 'line-backup-tools'
Write-Host $dataRoot
Remove-Item -LiteralPath $dataRoot -Recurse -Force
```

This removes credentials and all account archives under that directory. If `LINE_BACKUP_DATA_DIR` was set, replace `$dataRoot` with that exact directory. It does not securely erase storage-device remnants or separate copies/backups.

## Coverage limits

The archive is best effort. LINE may not return expired media, removed messages, complete OpenChat history, or all profile fields. E2EE media may remain unavailable when the needed key or ciphertext is missing. See the limits in [README.md](../README.md).
