import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadCredentials, saveCredentials } from "./credential-store.js";
import { BaseClient } from "@vyline/protocol/stack/base";
import { MemoryStorage } from "@vyline/protocol/stack/storage";
import { loginAndStore, restoreClient } from "./line-client.js";
import { backupAllProfileSnapshots, backupProfileSnapshot, collectAccount, collectOpenChatHistory, recoverArchivedEncryptedMedia, repairArchive } from "./collector.js";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { openArchive } from "./archive.js";
import { importIosBackup } from "./ios-import.js";
import { readHiddenInput } from "./hidden-input.js";
import { startArchiveGui } from "./gui.js";

const [command, accountId] = process.argv.slice(2);
const io = createInterface({ input: stdin, output: stdout });

function formatElapsed(startedAt: number): string {
  const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function createBackupProgress() {
  const startedAt = Date.now();
  let currentStep = "初期化中";
  const report = (message: string) => {
    currentStep = message;
    console.log(`[backup ${formatElapsed(startedAt)}] ${message}`);
  };
  const heartbeat = setInterval(() => {
    console.log(`[backup ${formatElapsed(startedAt)}] 実行中・応答待ちを含む: ${currentStep}`);
  }, 10_000);
  return {
    report,
    stop: () => clearInterval(heartbeat),
  };
}

try {
  if (accountId && !/^[A-Za-z0-9_-]{1,80}$/.test(accountId)) throw new Error("Invalid account ID");
  if (command === "accounts") {
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const files = await readdir(join(root, "credentials")).catch(() => []);
    console.log(files.length ? files.map((file) => file.replace(/\.json$/, "")).join("\n") : "保存済みアカウントはありません。");
  } else if (command === "status" && accountId) {
    const stored = await loadCredentials(accountId);
    console.log(stored ? `Stored session found (${stored.deviceMode}).` : "No stored session.");
  } else if (command === "gui" && accountId) {
    const gui = startArchiveGui(accountId);
    console.log(`バックアップGUIを起動しました: ${gui.url}`);
    console.log("終了するには Ctrl+C を押してください。");
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => { gui.stop(); resolve(); });
      process.once("SIGTERM", () => { gui.stop(); resolve(); });
    });
  } else if (command === "recover-media" && accountId) {
    const stored = await loadCredentials(accountId);
    if (!stored?.mid || !stored.protocolState) throw new Error("Offline media recovery requires saved E2EE keys and the account MID.");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const archivePath = join(root, "archives", `${accountId}.sqlite`);
    const base = new BaseClient({
      device: "IOSIPAD",
      endpoint: "legy-jp.line-apps.com",
      storage: new MemoryStorage(stored.protocolState as never),
      fetch: async () => { throw new Error("Network is disabled for recover-media."); },
    });
    base.profile = { mid: stored.mid } as NonNullable<BaseClient["profile"]>;
    const progress = createBackupProgress();
    try {
      progress.report(`開始: 保存済み暗号化メディアをローカル復号 (${accountId})`);
      const result = await recoverArchivedEncryptedMedia(base, accountId, archivePath, `${archivePath}.media`, progress.report);
      progress.report(`完了: ローカル復号${result.recovered}/${result.attempted}件・未解決${result.failed}件（LINEへの通信なし）`);
    } finally {
      progress.stop();
    }
  } else if (command === "profile-backup" && accountId) {
    const mid = process.argv[4] ?? "";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(mid)) throw new Error("profile-backup requires a valid user MID");
    const stored = await loadCredentials(accountId);
    if (!stored) throw new Error("No stored session. Run login first.");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const archivePath = join(root, "archives", `${accountId}.sqlite`);
    const progress = createBackupProgress();
    const client = await restoreClient(stored);
    try {
      progress.report(`開始: 1人分のプロフィール全体を保存 (${mid})`);
      const result = await backupProfileSnapshot(client, accountId, mid, archivePath, `${archivePath}.media`, progress.report);
      progress.report("API取得したプロフィールとセッション状態を保護して保存中");
      const protocolState = (client.base.storage as unknown as { getAll?: () => Record<string, unknown> }).getAll?.();
      if (protocolState) {
        await saveCredentials(accountId, {
          ...stored,
          authToken: client.authToken,
          ...(typeof protocolState.refreshToken === "string" ? { refreshToken: protocolState.refreshToken } : {}),
          protocolState,
          mid: client.base.profile?.mid ?? stored.mid,
        });
      }
      progress.report(`完了: プロフィール項目${result.contactFields} / 詳細API${result.targetProfile ? "取得" : "なし"} / 旧Contacts API${result.legacyContact ? "取得" : result.legacyError ? "非対応・失敗" : "該当なし"} / アイコンURL${result.avatarPath ? "あり" : "なし"} / HOME背景${result.homeCoverAvailable ? "保存済み" : "なし"}`);
    } catch (error) {
      progress.report(`失敗: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      progress.stop();
    }
  } else if (command === "profile-backup-all" && accountId) {
    const stored = await loadCredentials(accountId);
    if (!stored) throw new Error("No stored session. Run login first.");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const archivePath = join(root, "archives", `${accountId}.sqlite`);
    const progress = createBackupProgress();
    const client = await restoreClient(stored);
    try {
      progress.report(`開始: 保存済み友だち・個人トーク参加者のプロフィール全体を同期 (${accountId})`);
      const result = await backupAllProfileSnapshots(client, accountId, archivePath, `${archivePath}.media`, progress.report);
      progress.report("API取得したプロフィールとセッション状態を保護して保存中");
      const protocolState = (client.base.storage as unknown as { getAll?: () => Record<string, unknown> }).getAll?.();
      if (protocolState) {
        await saveCredentials(accountId, {
          ...stored,
          authToken: client.authToken,
          ...(typeof protocolState.refreshToken === "string" ? { refreshToken: protocolState.refreshToken } : {}),
          protocolState,
          mid: client.base.profile?.mid ?? stored.mid,
        });
      }
      progress.report(`完了: プロフィール${result.profiles}/${result.targets}人 / API失敗${result.apiFailures} / アイコン新規保存${result.avatarSaved}・失敗${result.avatarFailed} / 背景あり${result.backgrounds.available}・なし${result.backgrounds.unavailable}・失敗${result.backgrounds.failed}`);
    } catch (error) {
      progress.report(`失敗: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      progress.stop();
    }
  } else if (command === "openchat-backup" && accountId) {
    const stored = await loadCredentials(accountId);
    if (!stored) throw new Error("No stored session. Run login first.");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const archivePath = join(root, "archives", `${accountId}.sqlite`);
    const progress = createBackupProgress();
    try {
      progress.report(`開始: 保存済みOpenChatの履歴を追加取得 (${accountId})`);
      const client = await restoreClient(stored);
      const result = await collectOpenChatHistory(client, accountId, archivePath, `${archivePath}.media`, progress.report);
      const protocolState = (client.base.storage as unknown as { getAll?: () => Record<string, unknown> }).getAll?.();
      if (protocolState) {
        await saveCredentials(accountId, {
          ...stored,
          authToken: client.authToken,
          ...(typeof protocolState.refreshToken === "string" ? { refreshToken: protocolState.refreshToken } : {}),
          protocolState,
          mid: client.base.profile?.mid ?? stored.mid,
        });
      }
      progress.report(`完了: OpenChat${result.chats}件 / ページ${result.pages} / イベント${result.events} / 新規メッセージ${result.messages} / 添付保存${result.mediaSaved}・失敗${result.mediaFailed}`);
    } catch (error) {
      progress.report(`失敗: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      progress.stop();
    }
  } else if (command === "backup" && accountId) {
    const stored = await loadCredentials(accountId);
    if (!stored) throw new Error("No stored session. Run login first.");
    const pageArg = process.argv[4] ?? "1";
    const pages = pageArg === "--all" ? Infinity : Number(pageArg);
    const skipAlbumsIndex = process.argv.indexOf("--skip-albums", 5);
    const skipAlbumsMid = skipAlbumsIndex >= 0 ? process.argv[skipAlbumsIndex + 1] : undefined;
    if (skipAlbumsIndex >= 0 && (!skipAlbumsMid || !/^[A-Za-z0-9_-]{1,80}$/.test(skipAlbumsMid))) throw new Error("--skip-albums requires a chat MID");
    const skipLargeAlbumsIndex = process.argv.indexOf("--skip-albums-over", 5);
    // Large albums can trigger thousands of media requests. Keep the known
    // oversized album class out of normal backups unless the user opts in.
    const skipAlbumsOver = skipLargeAlbumsIndex >= 0 ? Number(process.argv[skipLargeAlbumsIndex + 1]) : 500;
    if (skipLargeAlbumsIndex >= 0 && (!Number.isInteger(skipAlbumsOver) || skipAlbumsOver! < 1)) throw new Error("--skip-albums-over requires a positive photo count");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const progress = createBackupProgress();
    try {
      progress.report(`開始: アカウント${accountId} / メッセージ取得${pages === Infinity ? "全ページ" : `${pages}ページ/トーク`}`);
      progress.report(`写真${skipAlbumsOver}枚以上のアルバムをスキップ`);
      progress.report("LINEセッションを復元中");
      const client = await restoreClient(stored);
      progress.report("LINEセッション復元完了。プロフィールとトークを取得します");
      const skipAlbumChatMids = new Set(skipAlbumsMid ? [skipAlbumsMid] : []);
      const result = await collectAccount(client, accountId, join(root, "archives", `${accountId}.sqlite`), pages, undefined, progress.report, skipAlbumChatMids, skipAlbumsOver);
      const protocolState = (client.base.storage as unknown as { getAll?: () => Record<string, unknown> }).getAll?.();
      if (protocolState) {
        progress.report("API取得した復号鍵とセッションを保護して保存中");
        await saveCredentials(accountId, {
          ...stored,
          authToken: client.authToken,
          ...(typeof protocolState.refreshToken === "string" ? { refreshToken: protocolState.refreshToken } : {}),
          protocolState,
          mid: client.base.profile?.mid ?? stored.mid,
        });
        const groupKeyCount = Object.keys(protocolState).filter((key) => /^e2eeGroupKeys:.+:\d+$/.test(key)).length;
        progress.report(`認証情報を保護して保存完了 (キャッシュ済みグループ鍵${groupKeyCount}件)`);
      }
      progress.report(`完了: 友だち${result.contacts} / 会話${result.conversations} / 新規メッセージ${result.messagesAdded}件`);
    } catch (error) {
      progress.report(`失敗: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      progress.stop();
    }
  } else if (command === "repair" && accountId) {
    const stored = await loadCredentials(accountId);
    if (!stored) throw new Error("No stored session. Run login first.");
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const archivePath = join(root, "archives", `${accountId}.sqlite`);
    const progress = createBackupProgress();
    try {
      progress.report(`開始: 保存済みアーカイブの不足分だけ修復 (${accountId})`);
      progress.report("保存済みLINEセッションを復元中");
      const client = await restoreClient(stored);
      progress.report("セッション復元完了。未復号文・未保存メディア・送信者プロフィールを修復します");
      let result: Awaited<ReturnType<typeof repairArchive>>;
      try {
        result = await repairArchive(client, accountId, archivePath, `${archivePath}.media`, progress.report, {
          retryMedia: process.argv.includes("--retry-media"),
          retryProfiles: process.argv.includes("--retry-profiles"),
          preserveEncryptedMedia: process.argv.includes("--preserve-encrypted-media"),
        });
      } finally {
        const protocolState = (client.base.storage as unknown as { getAll?: () => Record<string, unknown> }).getAll?.();
        if (protocolState) {
          await saveCredentials(accountId, {
            ...stored,
            authToken: client.authToken,
            ...(typeof protocolState.refreshToken === "string" ? { refreshToken: protocolState.refreshToken } : {}),
            protocolState,
            mid: client.base.profile?.mid ?? stored.mid,
          });
        }
      }
      progress.report(`修復完了: アーカイブ暗号文から復号${result.archivedMediaRecovery.recovered}/${result.archivedMediaRecovery.attempted}・未解決${result.archivedMediaRecovery.failed} / メッセージ復号${result.decrypted}/${result.decryptAttempted} / メディア${result.mediaSaved}/${result.mediaAttempted}（送信取消で取得不能${result.mediaUnavailable}件） / 暗号化データ保存${result.encryptedMediaSaved}/${result.encryptedMediaAttempted}・失敗${result.encryptedMediaFailed} / 送信者プロフィール${result.participantsSaved}/${result.participantsRequested} / 背景画像あり${result.profileBackgrounds.available}・背景なし${result.profileBackgrounds.unavailable}・失敗${result.profileBackgrounds.failed}`);
    } catch (error) {
      progress.report(`失敗: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      progress.stop();
    }
  } else if (command === "inspect" && accountId) {
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const db = openArchive(join(root, "archives", `${accountId}.sqlite`));
    try {
      for (const table of ["contacts", "conversations", "messages", "media", "extras"]) {
        const row = db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id=?`).get(accountId) as {n:number};
        console.log(`${table}: ${row.n}`);
      }
      const coverage = db.query("SELECT scope,status,detail FROM coverage WHERE account_id=? ORDER BY scope").all(accountId) as Array<{scope:string;status:string;detail:string|null}>;
      for (const row of coverage) console.log(`${row.status.padEnd(8)} ${row.scope}${row.detail ? ` (${row.detail})` : ""}`);
    } finally { db.close(); }
  } else if (command === "search" && accountId && process.argv[4]) {
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const db = openArchive(join(root, "archives", `${accountId}.sqlite`));
    try {
      const rows = db.query("SELECT chat_mid,message_id,sent_at,text FROM messages WHERE account_id=? AND text LIKE ? ORDER BY sent_at DESC LIMIT 100")
        .all(accountId, `%${process.argv.slice(4).join(" ")}%`) as Array<{chat_mid:string;message_id:string;sent_at:number;text:string}>;
      for (const row of rows) console.log(`${new Date(row.sent_at).toISOString()} [${row.chat_mid}] ${row.text}`);
      if (!rows.length) console.log("該当なし");
    } finally { db.close(); }
  } else if (command === "import-ios" && accountId && process.argv[4] && process.argv[5]) {
    const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
    const stored = await loadCredentials(accountId);
    if (!stored?.mid) throw new Error("Importing iOS data requires a saved account session with a MID");
    const password = await readHiddenInput("暗号化iOSバックアップのパスワード (入力内容は表示されません。入力後 Enter): ");
    const progress = createBackupProgress();
    try {
      progress.report(`開始: 暗号化iOSバックアップからアーカイブを補完 (${accountId})`);
      const result = await importIosBackup(accountId, stored.mid, process.argv[4], process.argv[5], password, join(root, "archives", `${accountId}.sqlite`), progress.report);
      progress.report(`完了: 友だち${result.contacts} / 会話${result.chats} / メッセージ${result.messages} / メディア紐付け${result.linkedMedia} / 未紐付け${result.missingMedia} / その他ファイル${result.files} (${result.bytes} bytes)`);
    } finally {
      progress.stop();
    }
  } else if (command === "login" && accountId) {
    const email = await io.question("LINE email: ");
    io.close();
    const password = await readHiddenInput("LINE password (入力内容は表示されません。入力後 Enter): ");
    console.log("LINE認証を実行中です。端末確認PINまたはエラーを待っています...");
    await loginAndStore(accountId, email, password);
  } else {
    console.log("Usage: bun run src/cli.ts <accounts | status <id> | login <id> | backup <id> [pages-per-chat|--all] [--skip-albums <chat-mid>] | repair <id> [--retry-media] [--retry-profiles] [--preserve-encrypted-media] | inspect <id> | gui <id> | search <id> <text> | import-ios <id> <backup-root> <udid>");
  }
} finally {
  io.close();
}
