# line-backup-tools

Windows-first local CLI for creating and browsing a personal archive of a LINE account you control. The tool reads data from LINE and a user-selected encrypted iOS device backup; it does not send messages. The protocol stack and LINE types are included under `vendor/` so the workspace can be installed together.

日本語ガイド: [README.ja.md](README.ja.md)

## Requirements and quick start

- Windows 10 or 11 (credential protection uses Windows DPAPI CurrentUser)
- [Bun](https://bun.sh/) 1.x
- A LINE account you control; complete device confirmation in LINE when prompted
- For `import-ios`, an encrypted Apple device backup and its password

```powershell
git clone <repository-url>
cd line-backup-tools
bun install --frozen-lockfile
bun run start accounts
bun run start login personal
bun run start backup personal 1
bun run start gui personal
```

The login command prompts for email and password; the password is hidden and is not stored. Avoid repeated login attempts. Stop if LINE reports a rate limit, verification, or authentication error. See [Security](SECURITY.md), [Privacy and local data](docs/data-and-privacy.md), and [Contributing](CONTRIBUTING.md) before sharing an archive or changing protocol behavior.

> **License:** The application is MIT-licensed. Vendored Vyline code retains its original copyright notice. Confirm the provenance of `vendor/ios-backup` and preserve each runtime dependency's license before redistributing a packaged build; details are in [third-party notices](THIRD_PARTY_NOTICES.md).

## Commands

```powershell
bun install
bun run start accounts
bun run start login account-a
bun run start backup account-a 1
bun run start backup account-a --all
bun run start backup account-a 1 --skip-albums <chat-mid>
bun run start backup account-a --all --skip-albums-over 500
bun run start repair account-a
bun run start repair account-a --retry-media
bun run start repair account-a --retry-profiles
bun run start repair account-a --preserve-encrypted-media
bun run start recover-media account-a
bun run start profile-backup account-a <user-mid>
bun run start profile-backup-all account-a
bun run start openchat-backup account-a
bun run start inspect account-a
bun run start gui account-a
bun run start search account-a keyword
bun run start import-ios account-a <backup-root> <udid>
```

The commands above are also available in Japanese in [README.ja.md](README.ja.md). `package.json` is marked `private` so Bun/npm will not treat this CLI repository as a publishable npm package.

`login` accepts an email and asks for the password without echoing it. If LINE requests device confirmation, follow the PIN shown in the terminal in the LINE app. During that LINE API login, `/LF1` supplies an encrypted E2EE key chain; the client imports every valid key entry after checking the Curve25519 key pair and any matching server public key. Tokens and protocol state are stored per account with Windows DPAPI CurrentUser. Passwords are not saved. The login output reports only the imported key count.

Avoid repeated login attempts. Use `login` only when you are ready to complete LINE's device confirmation. If it fails, stop and inspect the message before trying again.

`backup` saves the current profile, friends, joined chats, message metadata, profile icons and HOME cover snapshots, plus downloadable chat/album media. It prints elapsed time and each stage, and repeats the current stage every 10 seconds while waiting for LINE. For E2EE group history, it fetches the exact group key ID from LINE's read-only `getE2EEGroupSharedKey` API and caches it locally; it does not register or recreate keys. Updated protocol state is protected and saved after a backup. It also records personal/group notes, albums, OpenChat lists and members, then retrieves joined OpenChat event history. The default is one page of 100 messages per normal chat; use `--all` for paged backfill. Requests are sequential with a delay. `inspect` shows stored counts and coverage; `search` works offline.

`openchat-backup account-a` retrieves older event pages from joined OpenChats, adds visible messages and downloadable attachments to the same archive, and stores cursors for later incremental sync. Requests run sequentially with a delay.

`profile-backup account-a <user-mid>` refreshes one person's contact, legacy Contacts, and target-profile API records, stores a timestamped profile snapshot, downloads the current avatar when LINE returns an image path, and checks that person's HOME cover. It makes only the targeted profile requests and does not refresh other contacts.

`profile-backup-all account-a` performs the same profile snapshot for saved friends and private-chat participants in batches of 20, then saves changed avatar images and checks HOME covers. Recent cover checks within 24 hours are reused. API calls are sequential and stop immediately on authentication or rate-limit responses.

`repair` reuses archived raw messages to retry E2EE decryption of already saved ciphertext before it checks for missing data. LINE's video E2EE uses HMAC over the SHA-256 hashes of 128 KiB ciphertext chunks; image, audio, and file messages use HMAC over the whole ciphertext. The viewer can play recovered videos. `recover-media account-a` performs only local decryption with saved protocol keys and explicitly disables network access; use it first when encrypted media was archived. `repair` then downloads attachments still missing from the archive and resolves senders and 1:1 chat partners not present in the friend list. It does not refetch message history. Failed media and sender-profile lookups are not retried automatically; `--retry-media` or `--retry-profiles` opts in to those retries. `--preserve-encrypted-media` saves raw encrypted objects for messages whose media authentication fails; until recovered, the viewer offers the archived ciphertext as a download. Authenticated requests are sequential and stop on LINE authentication or rate-limit errors. It checks HOME profile covers once per 24 hours for saved friends and participants, then stores each changed cover image with its observation time. Attachments marked `UNSENT=true` are recorded as unavailable and are not retried. The friend profile view links directly to that friend's archived 1:1 chat when one exists.

LINE's separate `/EKBS4` cloud key-backup API returns a different encoded key format that is not yet validated as compatible with Letter Sealing. This tool does not import those values or accept user-supplied/Desktop key files; it uses only keys returned by the authenticated LINE login and Talk APIs.

`--skip-albums <chat-mid>` skips album listing and downloads for only that chat while continuing its notes and messages. By default, albums with 500 or more photos keep their metadata but skip photo downloads; messages and smaller albums continue. `--skip-albums-over <count>` changes that cutoff.

`gui` starts a read-only archive viewer on `127.0.0.1`. It shows contacts, saved icon and cover histories, conversations, named message senders with icons, metadata, message attachments, and albums grouped by album. Profile images are stored locally by content hash with observation times; the viewer serves those archived copies when available and falls back to the public CDN for older archives. It displays why an attachment is missing, including E2EE authentication failures and LINE-sent unsend markers; archived ciphertext is available as a separate download and is never presented as a playable video. The viewer itself does not call authenticated LINE APIs or change the archive. Press Ctrl+C in the terminal to stop it.

`import-ios` requires a saved LINE session MID so messages from the encrypted Apple device backup are assigned to the correct account. It asks for the Apple backup password without echoing or saving it, reports extraction and merge progress, imports contacts/chats/messages, links files to messages when metadata tokens match their backup paths, and preserves unmatched non-database LINE files with their original relative paths. Matching is best effort; extracted temporary files are removed when finished.

## Limits

- A fresh login is needed only when no session is stored or the LINE API key chain must be refreshed. The stored session already contains the account's protected login state.
- OpenChat history is collected from Square event pages. LINE can return membership or system events without message text, so a joined OpenChat can have zero visible messages. Complete VOOM feeds are not currently exposed by the vendored client.
- Note post media is not yet downloaded from LINE's Note service. iOS media linking is best effort because the device backup may not preserve a usable message-to-file identifier.
- Deletion/unsend history can only be retained if LINE returns those events; a vanished item is not treated as deletion.
- Media that has expired on LINE or fails E2EE authentication may still be present in an encrypted Apple device backup; importing requires that backup's password. If neither source has the bytes, the tool cannot recreate them.
- SQLite and media are local plaintext. Credential and protocol state are DPAPI protected. Do not place the archive folder in a shared location.
- `--all` can make many read requests. Stop on rate limits or access errors; do not repeatedly retry login.
- This is an unofficial client of LINE services. Protocol behavior can change; this tool makes no promise that a login or collection will always work.

## Repository docs

- [Japanese usage guide](README.ja.md)
- [Data and privacy](docs/data-and-privacy.md)
- [Security reporting and safe operation](SECURITY.md)
- [Contributing and local checks](CONTRIBUTING.md)
- [Third-party notices and license status](THIRD_PARTY_NOTICES.md)
- [Repository readiness review](docs/repo-readiness-review.md)
