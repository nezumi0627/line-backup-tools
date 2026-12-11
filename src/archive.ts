import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export type IncomingMessage = {
  accountId: string;
  chatMid: string;
  messageId: string;
  sentAt: number;
  text: string;
  metadata?: unknown;
  raw?: unknown;
};

export function serializeArchiveJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
}

export function openArchive(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS messages (
      account_id TEXT NOT NULL, chat_mid TEXT NOT NULL, message_id TEXT NOT NULL,
      sent_at INTEGER NOT NULL, text TEXT NOT NULL, metadata_json TEXT,
      raw_json TEXT,
      deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id, chat_mid, message_id)
    );
    CREATE TABLE IF NOT EXISTS message_versions (
      account_id TEXT NOT NULL, chat_mid TEXT NOT NULL, message_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL, text TEXT NOT NULL, metadata_json TEXT,
      PRIMARY KEY(account_id, chat_mid, message_id, observed_at)
    );
    CREATE TABLE IF NOT EXISTS sync_checkpoints (
      account_id TEXT PRIMARY KEY, cursor TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS contacts(account_id TEXT NOT NULL, mid TEXT NOT NULL, raw_json TEXT NOT NULL, PRIMARY KEY(account_id,mid));
    CREATE TABLE IF NOT EXISTS conversations(account_id TEXT NOT NULL, mid TEXT NOT NULL, raw_json TEXT NOT NULL, PRIMARY KEY(account_id,mid));
    CREATE TABLE IF NOT EXISTS media(account_id TEXT NOT NULL, chat_mid TEXT NOT NULL, message_id TEXT NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, content_type TEXT NOT NULL, PRIMARY KEY(account_id,chat_mid,message_id));
    CREATE TABLE IF NOT EXISTS encrypted_media(account_id TEXT NOT NULL, chat_mid TEXT NOT NULL, message_id TEXT NOT NULL, sha256 TEXT NOT NULL, path TEXT NOT NULL, content_type TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY(account_id,chat_mid,message_id,sha256));
    CREATE TABLE IF NOT EXISTS coverage(account_id TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(account_id,scope));
    CREATE TABLE IF NOT EXISTS account_profile(account_id TEXT PRIMARY KEY, raw_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS profile_images(account_id TEXT NOT NULL, mid TEXT NOT NULL, kind TEXT NOT NULL, sha256 TEXT NOT NULL, content_type TEXT NOT NULL, source_path TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY(account_id,mid,kind,sha256));
    CREATE TABLE IF NOT EXISTS extras(account_id TEXT NOT NULL, scope TEXT NOT NULL, record_id TEXT NOT NULL, raw_json TEXT NOT NULL, PRIMARY KEY(account_id,scope,record_id));
  `);
  return db;
}

export async function saveMedia(db: Database, accountId: string, chatMid: string, messageId: string, contentType: string, bytes: Uint8Array, mediaRoot: string): Promise<void> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = join(mediaRoot, accountId, sha256.slice(0, 2), sha256);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  db.query("INSERT OR REPLACE INTO media VALUES(?,?,?,?,?,?)").run(accountId, chatMid, messageId, sha256, path, contentType);
}

export async function saveMediaFromPath(db: Database, accountId: string, chatMid: string, messageId: string, contentType: string, sourcePath: string, mediaRoot: string): Promise<void> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(sourcePath)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const path = join(mediaRoot, accountId, sha256.slice(0, 2), sha256);
  await mkdir(dirname(path), { recursive: true });
  await copyFile(sourcePath, path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  db.query("INSERT OR REPLACE INTO media VALUES(?,?,?,?,?,?)").run(accountId, chatMid, messageId, sha256, path, contentType);
}

export async function saveEncryptedMedia(db: Database, accountId: string, chatMid: string, messageId: string, contentType: string, bytes: Uint8Array, mediaRoot: string): Promise<string> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = join(mediaRoot, accountId, "encrypted", sha256.slice(0, 2), sha256);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  db.query("INSERT OR IGNORE INTO encrypted_media VALUES(?,?,?,?,?,?,?)").run(accountId, chatMid, messageId, sha256, path, contentType, Date.now());
  return sha256;
}

export async function saveProfileImageSnapshot(db: Database, accountId: string, mid: string, kind: "avatar" | "cover", sourcePath: string, contentType: string, bytes: Uint8Array, mediaRoot: string): Promise<boolean> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = join(mediaRoot, accountId, "profiles", sha256.slice(0, 2), sha256);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  const result = db.query("INSERT OR IGNORE INTO profile_images VALUES(?,?,?,?,?,?,?)")
    .run(accountId, mid, kind, sha256, contentType, sourcePath, Date.now());
  return result.changes > 0;
}

export function hasMessage(db: Database, accountId: string, chatMid: string, messageId: string): boolean {
  return Boolean(db.query("SELECT 1 FROM messages WHERE account_id=? AND chat_mid=? AND message_id=?").get(accountId, chatMid, messageId));
}

export function messageNeedsDecryptRetry(db: Database, accountId: string, chatMid: string, messageId: string): boolean {
  return Boolean(db.query(`SELECT 1 FROM messages
    WHERE account_id=? AND chat_mid=? AND message_id=?
      AND instr(COALESCE(raw_json,''),?)>0`)
    .get(accountId, chatMid, messageId, '"_archiveDecryptionError"'));
}

export function hasMedia(db: Database, accountId: string, chatMid: string, messageId: string): boolean {
  return Boolean(db.query("SELECT 1 FROM media WHERE account_id=? AND chat_mid=? AND message_id=?").get(accountId, chatMid, messageId));
}

export function saveContacts(db: Database, accountId: string, rows: Array<{mid:string;raw:unknown}>): void {
  const insert = db.query("INSERT INTO contacts VALUES(?,?,?) ON CONFLICT(account_id,mid) DO UPDATE SET raw_json=excluded.raw_json");
  db.transaction(() => rows.forEach((row) => insert.run(accountId,row.mid,serializeArchiveJson(row.raw))))();
}

export function saveConversations(db: Database, accountId: string, rows: Array<{mid:string;raw:unknown}>): void {
  const insert = db.query("INSERT INTO conversations VALUES(?,?,?) ON CONFLICT(account_id,mid) DO UPDATE SET raw_json=excluded.raw_json");
  db.transaction(() => rows.forEach((row) => insert.run(accountId,row.mid,serializeArchiveJson(row.raw))))();
}

export function setCoverage(db: Database, accountId: string, scope: string, status: string, detail?: string): void {
  db.query("INSERT INTO coverage VALUES(?,?,?,?,?) ON CONFLICT(account_id,scope) DO UPDATE SET status=excluded.status,detail=excluded.detail,updated_at=excluded.updated_at")
    .run(accountId, scope, status, detail ?? null, Date.now());
}

export function refreshMessageMediaCoverage(db: Database, accountId: string): void {
  const rows = db.query("SELECT status,COUNT(*) AS n FROM coverage WHERE account_id=? AND scope LIKE 'message-media:%' GROUP BY status")
    .all(accountId) as Array<{ status: string; n: number }>;
  const counts = Object.fromEntries(rows.map((row) => [row.status, row.n]));
  const unresolved = (counts.retryable ?? 0) + (counts.unavailable ?? 0) + (counts.encrypted_saved ?? 0);
  setCoverage(db, accountId, "message-media", unresolved ? "partial" : "complete", `complete=${counts.complete ?? 0}; retryable=${counts.retryable ?? 0}; unavailable=${counts.unavailable ?? 0}; encryptedSaved=${counts.encrypted_saved ?? 0}`);
}

export function saveExtra(db: Database, accountId: string, scope: string, recordId: string, raw: unknown): void {
  db.query("INSERT OR REPLACE INTO extras VALUES(?,?,?,?)").run(accountId, scope, recordId, serializeArchiveJson(raw));
}

export function mergeMessages(db: Database, messages: IncomingMessage[], nextCursor: string): void {
  const tx = db.transaction(() => {
    const find = db.query("SELECT text, metadata_json FROM messages WHERE account_id=? AND chat_mid=? AND message_id=?");
    const version = db.query("INSERT OR IGNORE INTO message_versions VALUES (?, ?, ?, ?, ?, ?)");
    const upsert = db.query(`INSERT INTO messages(account_id,chat_mid,message_id,sent_at,text,metadata_json,raw_json,deleted)
      VALUES(?,?,?,?,?,?,?,0) ON CONFLICT(account_id,chat_mid,message_id) DO UPDATE SET
      sent_at=excluded.sent_at,text=excluded.text,metadata_json=excluded.metadata_json,raw_json=excluded.raw_json,deleted=0`);
    for (const message of messages) {
      const metadata = message.metadata === undefined ? null : serializeArchiveJson(message.metadata);
      const previous = find.get(message.accountId, message.chatMid, message.messageId) as {text:string;metadata_json:string|null}|null;
      if (previous && (previous.text !== message.text || previous.metadata_json !== metadata)) {
        version.run(message.accountId, message.chatMid, message.messageId, Date.now(), previous.text, previous.metadata_json);
      }
      const raw = message.raw === undefined ? null : serializeArchiveJson(message.raw);
      upsert.run(message.accountId, message.chatMid, message.messageId, message.sentAt, message.text, metadata, raw);
    }
    if (messages[0]) {
      db.query(`INSERT INTO sync_checkpoints VALUES (?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at`)
        .run(messages[0].accountId, nextCursor, Date.now());
    }
  });
  tx();
}
