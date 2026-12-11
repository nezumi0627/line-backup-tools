import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArchive } from "./archive.js";
import { collectAccount } from "./collector.js";

test("reports backup stages and completion for an empty account", async () => {
  const root = await mkdtemp(join(tmpdir(), "line-backup-progress-"));
  const progress: string[] = [];
  const client = {
    getMyProfile: async () => ({ mid: "self" }),
    fetchUsers: async () => [],
    fetchJoinedChats: async () => [],
    fetchJoinedSquares: async () => [],
    fetchJoinedSquareChats: async () => [],
    base: {
      profile: { mid: "self" },
      timeline: { listPost: async () => [] },
    },
  };

  try {
    const result = await collectAccount(client as never, "test", join(root, "archive.sqlite"), 1, undefined, (line) => progress.push(line));

    expect(result).toEqual({ contacts: 0, conversations: 0, messagesAdded: 0 });
    expect(progress.some((line) => line.includes("進行中"))).toBe(true);
    expect(progress.some((line) => line.includes("完了"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skips albums only for the requested chat while keeping other chat collection active", async () => {
  const root = await mkdtemp(join(tmpdir(), "line-backup-skip-album-"));
  const progress: string[] = [];
  let albumCalls = 0;
  let noteCalls = 0;
  const chat = { mid: "skip-chat", raw: {}, messageFetcher: async () => ({ fetch: async () => [] }) };
  const client = {
    getMyProfile: async () => ({ mid: "self" }),
    fetchUsers: async () => [],
    fetchJoinedChats: async () => [chat],
    fetchJoinedSquares: async () => [],
    fetchJoinedSquareChats: async () => [],
    base: {
      profile: { mid: "self" },
      timeline: { listPost: async () => { noteCalls++; return []; } },
      album: { list: async () => { albumCalls++; return { result: { albums: [] } }; } },
    },
  };
  const archivePath = join(root, "archive.sqlite");

  try {
    await collectAccount(client as never, "test", archivePath, 1, undefined, (line) => progress.push(line), new Set(["skip-chat"]));
    const db = openArchive(archivePath);
    const coverage = db.query("SELECT status FROM coverage WHERE account_id=? AND scope=?").get("test", "albums:skip-chat") as { status: string };
    db.close();
    expect(albumCalls).toBe(0);
    expect(noteCalls).toBe(2);
    expect(coverage.status).toBe("skipped_by_request");
    expect(progress.some((line) => line.includes("アルバムをスキップ"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("continues to later chats when one chat has no message box", async () => {
  const root = await mkdtemp(join(tmpdir(), "line-backup-missing-box-"));
  const progress: string[] = [];
  const chats = [
    { mid: "missing-box", raw: {}, messageFetcher: async () => { throw new Error("Message box not found."); } },
    { mid: "available-box", raw: {}, messageFetcher: async () => ({ fetch: async () => [] }) },
  ];
  const client = {
    getMyProfile: async () => ({ mid: "self" }),
    fetchUsers: async () => [],
    fetchJoinedChats: async () => chats,
    fetchJoinedSquares: async () => [],
    fetchJoinedSquareChats: async () => [],
    base: {
      profile: { mid: "self" },
      timeline: { listPost: async () => [] },
      album: { list: async () => ({ result: { albums: [] } }) },
    },
  };
  const archivePath = join(root, "archive.sqlite");

  try {
    await collectAccount(client as never, "test", archivePath, 1, undefined, (line) => progress.push(line));
    const db = openArchive(archivePath);
    const row = db.query("SELECT status FROM coverage WHERE account_id=? AND scope=?").get("test", "chat:missing-box") as { status: string };
    db.close();
    expect(row.status).toBe("retryable");
    expect(progress.some((line) => line.includes("2/2"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps undecrypted-message coverage accurate on a later diff-only run", async () => {
  const root = await mkdtemp(join(tmpdir(), "line-backup-undecrypted-"));
  const chat = {
    mid: "encrypted-chat",
    raw: {},
    messageFetcher: async () => ({ fetch: async () => [{
      raw: { id: "message-1", deliveredTime: 1, contentType: "NONE", contentMetadata: { e2eeVersion: "2" } },
      text: "",
      _decryptionError: "bad key",
    }] }),
  };
  const client = {
    getMyProfile: async () => ({ mid: "self" }),
    fetchUsers: async () => [],
    fetchJoinedChats: async () => [chat],
    fetchJoinedSquares: async () => [],
    fetchJoinedSquareChats: async () => [],
    base: { profile: { mid: "self" }, timeline: { listPost: async () => [] }, album: { list: async () => ({ result: { albums: [] } }) } },
  };
  const archivePath = join(root, "archive.sqlite");
  const readCoverage = () => {
    const db = openArchive(archivePath);
    const row = db.query("SELECT status,detail FROM coverage WHERE account_id=? AND scope=?").get("test", "chat:encrypted-chat") as { status: string; detail: string };
    const message = db.query("SELECT text,raw_json FROM messages WHERE account_id=? AND chat_mid=?").get("test", "encrypted-chat") as { text: string; raw_json: string };
    db.close();
    return { row, message };
  };

  try {
    await collectAccount(client as never, "test", archivePath);
    expect(readCoverage().row.detail).toContain("undecrypted=1");
    await collectAccount(client as never, "test", archivePath);
    const stored = readCoverage();
    expect(stored.row.status).toBe("partial");
    expect(stored.row.detail).toContain("undecrypted=1");
    expect(stored.message.text).toBe("");
    expect(stored.message.raw_json).toContain("_archiveDecryptionError");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
