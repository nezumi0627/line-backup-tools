import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { protectSecret, unprotectSecret } from "./secure-store.js";

export type Credentials = {
  authToken: string;
  refreshToken?: string;
  protocolState?: Record<string, unknown>;
  mid?: string;
  deviceMode: "IOSIPAD";
};

function root() {
  return process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
}

function accountPath(accountId: string) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(accountId)) throw new Error("Invalid account ID");
  return join(root(), "credentials", `${accountId}.json`);
}

export async function saveCredentials(accountId: string, credentials: Credentials): Promise<void> {
  const path = accountPath(accountId);
  await mkdir(join(root(), "credentials"), { recursive: true });
  const encrypted = await protectSecret(JSON.stringify(credentials));
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify({ version: 1, encrypted }), { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function loadCredentials(accountId: string): Promise<Credentials | null> {
  try {
    const envelope = JSON.parse(await readFile(accountPath(accountId), "utf8")) as { version?: number; encrypted?: string };
    if (envelope.version !== 1 || !envelope.encrypted) return null;
    return JSON.parse(await unprotectSecret(envelope.encrypted)) as Credentials;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function deleteCredentials(accountId: string): Promise<void> {
  await rm(accountPath(accountId), { force: true });
}
