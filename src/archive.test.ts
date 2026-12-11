import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hasMedia, mergeMessages, openArchive, saveMedia, type IncomingMessage } from "./archive.js";

const path = join(tmpdir(), `line-archive-${crypto.randomUUID()}.sqlite`);
afterEach(() => rmSync(path, { force: true }));

test("merges incremental messages without deleting archived messages", () => {
  const db = openArchive(path);
  const first: IncomingMessage = { accountId: "a", chatMid: "c", messageId: "m1", sentAt: 10, text: "before" };
  mergeMessages(db, [first], "cursor-1");
  mergeMessages(db, [{ ...first, text: "after" }], "cursor-2");
  const rows = db.query("SELECT text, deleted FROM messages").all() as Array<{text:string;deleted:number}>;
  expect(rows).toEqual([{ text: "after", deleted: 0 }]);
  expect(db.query("SELECT text FROM message_versions").all()).toEqual([{ text: "before" }]);
  expect(db.query("SELECT cursor FROM sync_checkpoints WHERE account_id='a'").get()).toEqual({ cursor: "cursor-2" });
  db.close();
});

test("detects already archived media before downloading it again", async () => {
  const db = openArchive(path);
  expect(hasMedia(db, "a", "c", "album-a-photo-1")).toBe(false);
  await saveMedia(db, "a", "c", "album-a-photo-1", "IMAGE", new Uint8Array([1, 2, 3]), `${path}.media`);
  expect(hasMedia(db, "a", "c", "album-a-photo-1")).toBe(true);
  db.close();
  rmSync(`${path}.media`, { recursive: true, force: true });
});
