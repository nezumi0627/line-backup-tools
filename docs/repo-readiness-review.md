# Repository readiness review

Date: 2026-12-11

## Summary

The app has useful local credential protection, and no known credentials, account archive, or personal account data were found in the project files scanned. The application is MIT-licensed, and the maintainer identifies `vendor/ios-backup` as original project code. The archive and media are plaintext, and the loopback viewer is not an authenticated multi-user service.

## Findings

### Informational — iOS backup parser provenance

The root application has an MIT license, and Vyline's MIT notice is retained for the copied protocol/type source. The maintainer identifies `vendor/ios-backup` as original project code; if that assumption changes, record its upstream license before redistributing it. Runtime dependency licenses must be inventoried before distributing a bundled executable. See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).

### Medium — message archives and media are plaintext

The credential envelope uses DPAPI CurrentUser (`src/credential-store.ts:25`, `src/secure-store.ts:12-13`), but SQLite and downloaded media are written separately as local files (`src/archive.ts:27`, `src/archive.ts:57`, `src/archive.ts:77`, `src/archive.ts:86`). Users must protect the directory and avoid sharing it. This is documented in [Data and privacy](data-and-privacy.md).

### Low — the loopback viewer has no per-user authentication

The viewer binds to `127.0.0.1` and checks the Host/Origin headers (`src/gui.ts:110`, `src/gui.ts:115`), which limits remote access from ordinary network interfaces. A local process able to reach the port can still request archive data. Do not forward or proxy the viewer port. This is documented in [Security](../SECURITY.md).

## Repository hygiene checks

- Known credential values, common local workspace paths, private-key PEM markers, and MID-shaped literals were not found in the scanned project files.
- No archive database, credential-store directory, or media folder was present in the repository root during this review.
- `.gitignore` was expanded to cover credentials, archives, SQLite sidecars, media, local environment files, and common OS artifacts.
- The repository has no remote and no initial commit yet; no publication or push was performed.

## Review limits

This was a source and documentation review, not a penetration test or a complete dependency license audit. The runtime tests passed. Dependency notices still need review before distributing a bundled executable.
