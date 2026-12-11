import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadCredentials, saveCredentials } from "./credential-store.js";

const previousDataDir = process.env.LINE_BACKUP_DATA_DIR;
let tempDir = "";

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.LINE_BACKUP_DATA_DIR;
  else process.env.LINE_BACKUP_DATA_DIR = previousDataDir;
});

describe("credential store", () => {
  test("protects and restores credentials per account", async () => {
    if (process.platform !== "win32") return;
    tempDir = await mkdtemp(join(tmpdir(), "line-backup-tools-"));
    process.env.LINE_BACKUP_DATA_DIR = tempDir;
    const expected = { authToken: "test-token", mid: "u123", deviceMode: "IOSIPAD" as const };
    await saveCredentials("account-a", expected);
    expect(await loadCredentials("account-a")).toEqual(expected);
    expect(await loadCredentials("account-b")).toBeNull();
  });
});
