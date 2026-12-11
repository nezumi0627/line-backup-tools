import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { extractBackup } from "../vendor/ios-backup/extract.js";
import { findLineDatabases, parseLineDatabases } from "../vendor/ios-backup/parse.js";
import { openArchive, mergeMessages, saveContacts, saveConversations, setCoverage, saveMedia, saveExtra } from "./archive.js";
import { findIosMediaFile, iosMediaContentType, iosMediaMimeType, isIosMediaContentType, metadataTokens } from "./ios-media.js";

export async function importIosBackup(accountId: string, expectedMid: string, backupRoot: string, udid: string, password: string, archivePath: string, onProgress: (message: string) => void = () => {}) {
  if (!expectedMid) throw new Error("The saved LINE session has no MID; login once before importing this backup");
  const temp = await mkdtemp(join(tmpdir(), "line-backup-import-"));
  const extractedDir = join(temp, "extracted");
  const db = openArchive(archivePath);
  try {
    onProgress("暗号化iOSバックアップを展開中");
    const extraction = await extractBackup({ backupRoot, udid, password, outputDir: extractedDir, onProgress: (progress) => onProgress(`${progress.stage}: ${progress.current}/${progress.total} ${progress.message}`) });
    onProgress(`LINEアプリファイル${extraction.lineFiles.length}件を展開しました。データベース解析中`);
    const paths = findLineDatabases(extractedDir);
    if (!paths) throw new Error("LINE databases were not found in this device backup");
    const parsed = await parseLineDatabases({
      lineDbPath: paths.lineDb,
      unifiedGroupDbPath: paths.unifiedGroupDb,
      outputDir: join(temp, "parsed"),
      myMid: expectedMid,
    });
    onProgress(`解析完了: 会話${parsed.chats.length} / メッセージ${[...parsed.messages.values()].reduce((sum, messages) => sum + messages.length, 0)}`);
    const contactsDb = new Database(paths.lineDb, { readonly: true });
    let contacts: Array<{mid:string;raw:unknown}> = [];
    try {
      contacts = (contactsDb.query("SELECT ZMID,ZNAME,ZCUSTOMNAME,ZADDRESSBOOKNAME FROM ZUSER").all() as Array<{ZMID:string|null;ZNAME:string|null;ZCUSTOMNAME:string|null;ZADDRESSBOOKNAME:string|null}>)
        .filter((row) => row.ZMID)
        .map((row) => ({ mid: row.ZMID!, raw: { displayName: row.ZNAME, customName: row.ZCUSTOMNAME, addressBookName: row.ZADDRESSBOOKNAME, source: "ios-device-backup" } }));
    } finally { contactsDb.close(); }
    saveContacts(db, accountId, contacts);
    const chatRows = parsed.chats.map((chat) => ({ mid: chat.chatMid, raw: { ...chat, source: "ios-device-backup" } }));
    saveConversations(db, accountId, chatRows);
    let count = 0;
    let mergedChats = 0;
    for (const [chatMid, messages] of parsed.messages) {
      const incoming = messages.map((message) => ({
        accountId,
        chatMid,
        messageId: String(message.id),
        sentAt: message.ts,
        text: message.text ?? "",
        metadata: message.contentMetadata,
        raw: { ...message, source: "ios-device-backup" },
      }));
      mergeMessages(db, incoming, `ios:${parsed.exportedAt}`);
      count += incoming.length;
      mergedChats++;
      if (mergedChats % 10 === 0 || mergedChats === parsed.messages.size) onProgress(`iOSメッセージをマージ中: ${mergedChats}/${parsed.messages.size}トーク・${count}件`);
    }
    const mediaCandidates = extraction.lineFiles.filter((file) => !/\.(sqlite|db|storedata)$/i.test(file.relativePath));
    const matchedFiles = new Set<string>();
    let linkedMedia = 0;
    let missingMedia = 0;
    let scannedMediaMessages = 0;
    for (const [chatMid, messages] of parsed.messages) for (const message of messages) {
      scannedMediaMessages++;
      if (!isIosMediaContentType(message.contentType)) continue;
      const file = findIosMediaFile([String(message.id), ...metadataTokens(message.contentMetadata)], mediaCandidates);
      if (!file) { missingMedia++; continue; }
      try {
        const data = new Uint8Array(await Bun.file(file.localPath).arrayBuffer());
        const kind = iosMediaContentType(message.contentType);
        await saveMedia(db, accountId, chatMid, String(message.id), iosMediaMimeType(file.relativePath, kind), data, `${archivePath}.media`);
        saveExtra(db, accountId, `ios-message-media:${chatMid}`, String(message.id), { relativePath: file.relativePath, contentType: kind });
        matchedFiles.add(file.localPath);
        linkedMedia++;
      } catch { missingMedia++; }
      if (scannedMediaMessages % 100 === 0) onProgress(`iOSメディアを照合中: メッセージ${scannedMediaMessages}件・紐付け${linkedMedia}`);
    }
    let files = 0;
    let bytes = 0;
    for (const file of mediaCandidates) {
      if (matchedFiles.has(file.localPath)) continue;
      const data = new Uint8Array(await Bun.file(file.localPath).arrayBuffer());
      const id = createHash("sha256").update(file.relativePath).digest("hex");
      const contentType = file.relativePath.split(".").at(-1)?.toLowerCase() ?? "unknown";
      await saveMedia(db, accountId, "_ios-device-backup", `file:${id}`, `IOS_BACKUP:${contentType}`, data, `${archivePath}.media`);
      saveExtra(db, accountId, "ios-backup-files", id, { relativePath: file.relativePath, size: file.size, domain: file.domain });
      files++;
      bytes += data.byteLength;
    }
    setCoverage(db, accountId, "ios-device-backup", missingMedia ? "partial" : "complete", `contacts=${contacts.length};chats=${parsed.chats.length};messages=${count};linkedMedia=${linkedMedia};unmatchedMedia=${missingMedia};unlinkedFiles=${files};bytes=${bytes}`);
    return { chats: parsed.chats.length, messages: count, contacts: contacts.length, files, bytes, linkedMedia, missingMedia };
  } catch (error) {
    setCoverage(db, accountId, "ios-device-backup", "partial", String(error).slice(0, 240));
    throw error;
  } finally {
    db.close();
    await rm(temp, { recursive: true, force: true });
  }
}
