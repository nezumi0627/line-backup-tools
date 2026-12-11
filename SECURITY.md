# Security

## Safe operation

- Use this tool only with a LINE account you control and data you are authorized to archive.
- Login and backup use LINE's authenticated APIs. They can trigger device confirmation, rate limits, or account security checks. Do not automate repeated login attempts; stop on authentication, verification, or rate-limit errors.
- The archive viewer is read-only and binds to `127.0.0.1`. Do not expose or forward its port to a LAN, public network, or reverse proxy. Other software running as your Windows user can still access local files and the local viewer.
- SQLite archives and media are plaintext. Protect the Windows account and the directory containing the archive. Do not upload or commit archives, credentials, screenshots, logs, or real-account fixtures.
- Credential and protocol state files are protected by Windows DPAPI CurrentUser. They are not portable to another Windows user or machine. Passwords and iOS backup passwords are prompted without echo and are not saved by the application.
- Treat iOS backups and all exported archive files as sensitive. The iOS import operation temporarily extracts files and removes its temporary directory when it finishes.

## Reporting a vulnerability

Do not include account credentials, LINE tokens, PINs, message contents, MIDs, or archive files in a public issue. This repository does not yet define a private security contact. Until a private contact is configured, avoid publishing exploit details; contact the repository owner through a private channel and provide a minimal reproduction using synthetic data.

## Scope and limitations

This is a local personal archiver, not a hardened multi-user service. The local viewer has no user login because it is intended to stay on loopback. A local process with access to the same machine can read archive data. No security audit can guarantee that LINE will continue to accept the login or backup behavior.
