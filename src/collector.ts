import { SquareMessage, TalkMessage, type Client } from "@vyline/protocol/stack";
import type { BaseClient } from "@vyline/protocol/stack/base";
import type { Message } from "@vyline/line-types";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { decryptE2eeMediaResponseToFile } from "../vendor/protocol-stack/base/obs/mod.js";
import { openArchive, hasMessage, messageNeedsDecryptRetry, hasMedia, mergeMessages, saveContacts, saveConversations, saveMedia, saveMediaFromPath, saveEncryptedMedia, saveProfileImageSnapshot, serializeArchiveJson, setCoverage, refreshMessageMediaCoverage, saveExtra } from "./archive.js";
import { nextPageCursor } from "./pagination.js";

function profileImagePath(raw: Record<string, unknown>, kind: "avatar" | "cover"): string {
  const profile = raw.targetProfileDetail && typeof raw.targetProfileDetail === "object" ? raw.targetProfileDetail as Record<string, unknown> : raw;
  const friend = raw.friendDetail && typeof raw.friendDetail === "object" ? raw.friendDetail as Record<string, unknown> : {};
  const friendUser = friend.user && typeof friend.user === "object" ? friend.user as Record<string, unknown> : {};
  const keys = kind === "avatar" ? ["picturePath", "thumbnailUrl"] : ["coverPath", "coverImage", "backgroundPath", "coverImageUrl"];
  for (const source of [profile, friendUser, raw]) for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0 && value.length < 2048) return value;
    if (value && typeof value === "object") {
      const row = value as Record<string, unknown>;
      for (const field of ["url", "path", "picturePath", "thumbnailUrl"]) if (typeof row[field] === "string" && String(row[field]).length < 2048) return String(row[field]);
    }
  }
  return "";
}

function publicProfileImageUrl(path: string): URL | null {
  try {
    const url = path.startsWith("https://") ? new URL(path) : new URL(`/${path.replace(/^\/+/, "")}`, "https://profile.line-scdn.net");
    return url.protocol === "https:" && ["profile.line-scdn.net", "obs.line-scdn.net", "obs.line-apps.com"].includes(url.hostname) ? url : null;
  } catch { return null; }
}

function rethrowIfLineSafetyStop(error: unknown): void {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (/(?:\b(?:401|403|429)\b|FORBIDDEN|TOO[_ ]MANY[_ ]REQUESTS|RATE[_ ]?LIMIT|THROTTL|RETRY[_ ]LATER|HUMAN[_ ]VERIFICATION|VERIFICATION[_ ]REQUIRED|AUTHENTICATION_FAIL|INVALID_AUTH_TOKEN|TOKEN_EXPIRED|SESSION[_ ]EXPIRED|LOGGED[_ ]OUT)/i.test(message)) {
    throw new Error(`LINEが制限または再認証を求めたため、追加リクエストを停止しました: ${message.slice(0, 180)}`);
  }
}

async function captureProfileImages(db: ReturnType<typeof openArchive>, accountId: string, targets: Array<{ mid: string; raw: Record<string, unknown> }>, mediaRoot: string, onProgress: (message: string) => void, coverageScope = "profile-images", kinds: Array<"avatar" | "cover"> = ["avatar", "cover"]): Promise<{ attempted: number; saved: number; failed: number }> {
  let saved = 0, failed = 0, attempted = 0;
  const jobs = targets.flatMap((target) => kinds.map((kind) => ({ ...target, kind, path: profileImagePath(target.raw, kind) }))
    .filter((job) => {
      if (!job.path) return false;
      const saved = db.query("SELECT sha256 FROM profile_images WHERE account_id=? AND mid=? AND kind=? AND source_path=? ORDER BY observed_at DESC LIMIT 1")
        .get(accountId, job.mid, job.kind, job.path) as { sha256: string } | null;
      return !saved || !existsSync(join(mediaRoot, accountId, "profiles", saved.sha256.slice(0, 2), saved.sha256));
    }));
  for (const [index, job] of jobs.entries()) {
    const source = publicProfileImageUrl(job.path);
    attempted++;
    try {
      if (!source) throw new Error("unsupported profile image host");
      const response = await fetch(source, { signal: AbortSignal.timeout(8_000) });
      const contentType = response.headers.get("content-type")?.split(";")[0] ?? "";
      if (!response.ok || !/^image\/(jpeg|png|gif|webp|avif)$/i.test(contentType)) throw new Error(`image response ${response.status} ${contentType}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("image size out of range");
      if (await saveProfileImageSnapshot(db, accountId, job.mid, job.kind, job.path, contentType, bytes, mediaRoot)) saved++;
    } catch { failed++; }
    if ((index + 1) % 10 === 0 || index + 1 === jobs.length) onProgress(`プロフィール画像 ${index + 1}/${jobs.length}件確認（新規保存${saved}件）`);
    if (index + 1 < jobs.length) await new Promise((resolve) => setTimeout(resolve, 350));
  }
  setCoverage(db, accountId, coverageScope, failed ? "partial" : "complete", `checked=${attempted}; new=${saved}; failed=${failed}`);
  return { attempted, saved, failed };
}

async function captureProfileBackgrounds(client: Client, db: ReturnType<typeof openArchive>, accountId: string, targets: Array<{ mid: string; raw: Record<string, unknown> }>, mediaRoot: string, onProgress: (message: string) => void, options: { forceMids?: Set<string>; updateAggregate?: boolean } = {}): Promise<{ available: number; unavailable: number; failed: number }> {
  const unique = [...new Map(targets.filter((target) => target.mid.startsWith("u")).map((target) => [target.mid, target])).values()];
  const images: Array<{ mid: string; raw: Record<string, unknown> }> = [];
  let found = 0;
  let unavailable = 0;
  let failed = 0;
  let cached = 0;
  const refreshAfterMs = 24 * 60 * 60 * 1000;
  onProgress(`プロフィール背景: ${unique.length}人を逐次確認`);
  for (const [index, target] of unique.entries()) {
    const previous = db.query("SELECT updated_at FROM coverage WHERE account_id=? AND scope=?").get(accountId, `profile-background:${target.mid}`) as { updated_at: number } | null;
    if (previous && Date.now() - previous.updated_at < refreshAfterMs && !options.forceMids?.has(target.mid)) {
      cached++;
      if ((index + 1) % 5 === 0 || index + 1 === unique.length) onProgress(`プロフィール背景: ${index + 1}/${unique.length}人（直近確認済み${cached}・新規確認は順次）`);
      continue;
    }
    try {
      const response = await client.voom.call("HOME", {
        routing: "MYHOME_RENEWAL",
        path: `/api/v1/home/cover.json?homeId=${encodeURIComponent(target.mid)}`,
      });
      if (response.code !== 0) {
        const error = new Error(`HOME cover API code ${response.code}`);
        rethrowIfLineSafetyStop(error);
        throw error;
      }
      const result = response.result as { coverObsInfo?: { objectId?: string; obsNamespace?: string }; isDefaultCover?: boolean } | null;
      const info = result?.coverObsInfo;
      if (info?.objectId && result?.isDefaultCover !== true) {
        const url = `https://obs.line-apps.com/r/myhome/${encodeURIComponent(info.obsNamespace || "c")}/${encodeURIComponent(info.objectId)}`;
        saveExtra(db, accountId, "profile-backgrounds", target.mid, { url, objectId: info.objectId, obsNamespace: info.obsNamespace || "c", observedAt: Date.now() });
        images.push({ mid: target.mid, raw: { ...target.raw, coverPath: url } });
        setCoverage(db, accountId, `profile-background:${target.mid}`, "available", "background object found; image snapshot queued");
        found++;
      } else {
        setCoverage(db, accountId, `profile-background:${target.mid}`, "not_available", "profile has no custom HOME cover");
        unavailable++;
      }
    } catch (error) {
      rethrowIfLineSafetyStop(error);
      setCoverage(db, accountId, `profile-background:${target.mid}`, "partial", String(error).slice(0, 200));
      failed++;
    }
    if ((index + 1) % 5 === 0 || index + 1 === unique.length) onProgress(`プロフィール背景: ${index + 1}/${unique.length}人（画像あり${found}・背景なし${unavailable}・失敗${failed}・直近確認済み${cached}）`);
    if (index + 1 < unique.length) await new Promise((resolve) => setTimeout(resolve, 800));
  }
  const imageResult = images.length ? await captureProfileImages(db, accountId, images, mediaRoot, onProgress, "profile-background-images", ["cover"]) : { attempted: 0, saved: 0, failed: 0 };
  const availableTotal = (db.query("SELECT COUNT(*) AS n FROM extras WHERE account_id=? AND scope=?").get(accountId, "profile-backgrounds") as { n: number }).n;
  const snapshotTotal = (db.query("SELECT COUNT(*) AS n FROM profile_images WHERE account_id=? AND kind=?").get(accountId, "cover") as { n: number }).n;
  const unavailableTotal = (db.query("SELECT COUNT(*) AS n FROM coverage WHERE account_id=? AND scope LIKE ? AND status=?").get(accountId, "profile-background:%", "not_available") as { n: number }).n;
  const imageMissing = Math.max(0, availableTotal - snapshotTotal);
  if (options.updateAggregate !== false) {
    setCoverage(db, accountId, "profile-backgrounds", failed || imageResult.failed || imageMissing ? "partial" : "complete", `checked=${unique.length - cached}; cached=${cached}; available=${availableTotal}; noCustomCover=${unavailable}; failed=${failed}; snapshots=${snapshotTotal}; imageFailed=${imageResult.failed}; imageNew=${imageResult.saved}`);
  }
  return { available: availableTotal, unavailable: unavailableTotal, failed: failed + imageResult.failed + (options.updateAggregate === false ? 0 : imageMissing) };
}

/** Refreshes one contact profile and its profile images without touching other chats or contacts. */
export async function backupProfileSnapshot(client: Client, accountId: string, mid: string, archivePath: string, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}) {
  const db = openArchive(archivePath);
  try {
    const priorRow = db.query("SELECT raw_json FROM contacts WHERE account_id=? AND mid=?").get(accountId, mid) as { raw_json?: string } | null;
    const prior = priorRow?.raw_json ? JSON.parse(priorRow.raw_json) as Record<string, any> : {};
    onProgress(`プロフィール取得: ${mid} の連絡先詳細を1件照会`);
    const contact = await client.getUser(mid);
    await new Promise((resolve) => setTimeout(resolve, 800));
    let legacyContact: Record<string, any> | null = null;
    let legacyError = "";
    onProgress("旧Contacts APIを同じMIDだけ照会中");
    try {
      const legacyResult = await client.base.talk.getContactsV2({ mids: [mid] });
      legacyContact = (legacyResult.contacts?.[mid]?.contact as unknown as Record<string, any> | undefined) ?? null;
    } catch (error) {
      rethrowIfLineSafetyStop(error);
      legacyError = String(error).slice(0, 200);
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    onProgress("プロフィール詳細APIを照会中");
    const targetResult = await client.base.relation.getTargetProfiles({
      request: { targetUsers: [{ targetUserMid: mid }], syncReason: "AUTO_REPAIR" },
    });
    const targetProfile = targetResult.responses?.find((row) => row.targetUserMid === mid) ?? null;
    const incoming = contact.raw as unknown as Record<string, any>;
    const priorProfile = prior.targetProfileDetail && typeof prior.targetProfileDetail === "object" ? prior.targetProfileDetail : {};
    const incomingProfile = incoming.targetProfileDetail && typeof incoming.targetProfileDetail === "object" ? incoming.targetProfileDetail : {};
    const targetDetail = targetProfile?.targetProfileDetail && typeof targetProfile.targetProfileDetail === "object" ? targetProfile.targetProfileDetail : {};
    const merged = {
      ...prior,
      ...incoming,
      ...(legacyContact?.picturePath ? { picturePath: legacyContact.picturePath } : {}),
      ...(legacyContact?.thumbnailUrl ? { thumbnailUrl: legacyContact.thumbnailUrl } : {}),
      ...(legacyContact?.statusMessage ? { statusMessage: legacyContact.statusMessage } : {}),
      ...(legacyContact ? { legacyContact } : {}),
      targetProfileDetail: { ...priorProfile, ...incomingProfile, ...targetDetail },
      friendDetail: { ...prior.friendDetail, ...incoming.friendDetail, user: { ...prior.friendDetail?.user, ...incoming.friendDetail?.user } },
      blockDetail: incoming.blockDetail ?? prior.blockDetail,
      recommendationDetail: incoming.recommendationDetail ?? prior.recommendationDetail,
      notificationSettingEntry: incoming.notificationSettingEntry ?? prior.notificationSettingEntry,
    };
    saveContacts(db, accountId, [{ mid, raw: merged }]);
    const avatarPath = profileImagePath(merged, "avatar");
    if (avatarPath) {
      await captureProfileImages(db, accountId, [{ mid, raw: merged }], mediaRoot, onProgress, `profile-image:${mid}`, ["avatar"]);
    } else {
      setCoverage(db, accountId, `profile-image:${mid}`, "not_available", "LINE contact and target-profile APIs returned no picturePath or thumbnailUrl");
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    onProgress("HOME背景を1件照会中");
    const background = await captureProfileBackgrounds(client, db, accountId, [{ mid, raw: merged }], mediaRoot, onProgress, { forceMids: new Set([mid]), updateAggregate: false });
    const backgroundStatus = db.query("SELECT status FROM coverage WHERE account_id=? AND scope=?").get(accountId, `profile-background:${mid}`) as { status?: string } | null;
    const backgroundRow = db.query("SELECT raw_json FROM extras WHERE account_id=? AND scope=? AND record_id=?").get(accountId, "profile-backgrounds", mid) as { raw_json?: string } | null;
    const observedAt = Date.now();
    saveExtra(db, accountId, "profile-history", `${mid}:${observedAt}`, {
      mid,
      observedAt,
      contactProfile: merged,
      targetProfile,
      legacyContact,
      legacyError: legacyError || null,
      homeCover: backgroundRow?.raw_json ? JSON.parse(backgroundRow.raw_json) : null,
    });
    const homeCoverAvailable = backgroundStatus?.status === "available";
    setCoverage(db, accountId, `profile-full:${mid}`, "complete", `observedAt=${observedAt}; contactFields=${Object.keys(merged).length}; targetProfile=${Boolean(targetProfile)}; avatarPath=${Boolean(avatarPath)}; homeCoverAvailable=${homeCoverAvailable}; coverFailures=${background.failed}`);
    return { mid, observedAt, contactFields: Object.keys(merged).length, targetProfile: Boolean(targetProfile), legacyContact: Boolean(legacyContact), legacyError, avatarPath: Boolean(avatarPath), homeCoverAvailable, background };
  } finally {
    db.close();
  }
}

/** Refreshes timestamped full-profile snapshots for saved friends and private-chat participants. */
export async function backupAllProfileSnapshots(client: Client, accountId: string, archivePath: string, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}) {
  const db = openArchive(archivePath);
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const friendRows = db.query("SELECT mid,raw_json FROM contacts WHERE account_id=? ORDER BY mid").all(accountId) as Array<{ mid: string; raw_json: string }>;
    const friendMids = friendRows.map((row) => row.mid);
    const profileRows = db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=? ORDER BY record_id").all(accountId, "participant-profiles") as Array<{ record_id: string; raw_json: string }>;
    const peerRows = db.query("SELECT mid,raw_json FROM conversations WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>;
    const selfRaw = JSON.parse((db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null)?.raw_json ?? "{}");
    const selfMid = typeof selfRaw.mid === "string" ? selfRaw.mid : "";
    const friendMidSet = new Set(friendMids);
    const existing = new Map<string, Record<string, any>>();
    for (const row of friendRows) existing.set(row.mid, JSON.parse(row.raw_json));
    for (const row of profileRows) existing.set(row.record_id, JSON.parse(row.raw_json));
    const mids = new Set([...existing.keys()]);
    for (const row of peerRows) {
      const chat = JSON.parse(row.raw_json) as Record<string, unknown>;
      if ((chat.type === "PEER" || chat.type === 2) && row.mid.startsWith("u")) mids.add(row.mid);
    }
    if (selfMid) mids.delete(selfMid);
    const targetMids = [...mids].filter((mid) => mid.startsWith("u")).sort();
    const chunk = <T,>(items: T[], size: number) => Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
    const v3Profiles = new Map<string, Record<string, any>>();
    const targetProfiles = new Map<string, Record<string, any>>();
    const legacyContacts = new Map<string, Record<string, any>>();
    const failures = new Map<string, string[]>();
    const request = async (label: string, fn: () => Promise<unknown>, failMids: string[], consume: (result: any) => void) => {
      try {
        const result = await fn();
        consume(result);
      } catch (error) {
        rethrowIfLineSafetyStop(error);
        for (const mid of failMids) failures.set(mid, [...(failures.get(mid) ?? []), `${label}: ${String(error).slice(0, 160)}`]);
        onProgress(`${label}: ${failMids.length}人分で取得失敗（再試行せず続行）`);
      }
      await delay(1_000);
    };
    const batches = chunk(targetMids, 20);
    onProgress(`プロフィール一括保存: 友だち${friendMids.length}人・個人トーク参加者を含む${targetMids.length}人を確認`);
    for (const [index, batch] of batches.entries()) {
      await request(`連絡先プロフィール ${index + 1}/${batches.length}`, () => client.base.relation.getContactsV3({ mids: batch }), batch, (result) => {
        for (const row of result.responses ?? []) v3Profiles.set(row.targetUserMid, row);
      });
    }
    for (const [index, batch] of batches.entries()) {
      await request(`詳細プロフィール ${index + 1}/${batches.length}`, () => client.base.relation.getTargetProfiles({ request: { targetUsers: batch.map((targetUserMid) => ({ targetUserMid })), syncReason: "AUTO_REPAIR" } }), batch, (result) => {
        for (const row of result.responses ?? []) targetProfiles.set(row.targetUserMid, row);
      });
    }
    const legacyBatches = chunk(friendMids, 20);
    for (const [index, batch] of legacyBatches.entries()) {
      await request(`旧Contacts ${index + 1}/${legacyBatches.length}`, () => client.base.talk.getContactsV2({ mids: batch }), batch, (result) => {
        for (const [mid, entry] of Object.entries(result.contacts ?? {})) {
          const contact = (entry as { contact?: Record<string, any> }).contact;
          if (contact) legacyContacts.set(mid, contact);
        }
      });
    }

    const timestamp = Date.now();
    const profileTargets: Array<{ mid: string; raw: Record<string, any> }> = [];
    let savedProfiles = 0;
    for (const mid of targetMids) {
      const prior = existing.get(mid) ?? {};
      const incoming = v3Profiles.get(mid) ?? {};
      const oldProfile = prior.targetProfileDetail && typeof prior.targetProfileDetail === "object" ? prior.targetProfileDetail : {};
      const newProfile = incoming.targetProfileDetail && typeof incoming.targetProfileDetail === "object" ? incoming.targetProfileDetail : {};
      const targetRow = targetProfiles.get(mid);
      const targetDetail = targetRow?.targetProfileDetail && typeof targetRow.targetProfileDetail === "object" ? targetRow.targetProfileDetail : {};
      const legacy = legacyContacts.get(mid) ?? null;
      const oldFriend = prior.friendDetail && typeof prior.friendDetail === "object" ? prior.friendDetail : {};
      const newFriend = incoming.friendDetail && typeof incoming.friendDetail === "object" ? incoming.friendDetail : {};
      const merged = {
        ...prior,
        ...incoming,
        ...(legacy?.picturePath ? { picturePath: legacy.picturePath } : {}),
        ...(legacy?.thumbnailUrl ? { thumbnailUrl: legacy.thumbnailUrl } : {}),
        ...(legacy?.statusMessage ? { statusMessage: legacy.statusMessage } : {}),
        ...(legacy ? { legacyContact: legacy } : {}),
        targetProfileDetail: { ...oldProfile, ...newProfile, ...targetDetail },
        friendDetail: { ...oldFriend, ...newFriend, user: { ...oldFriend.user, ...newFriend.user } },
        blockDetail: incoming.blockDetail ?? prior.blockDetail,
        recommendationDetail: incoming.recommendationDetail ?? prior.recommendationDetail,
        notificationSettingEntry: incoming.notificationSettingEntry ?? prior.notificationSettingEntry,
      };
      if (friendMidSet.has(mid)) saveContacts(db, accountId, [{ mid, raw: merged }]);
      else saveExtra(db, accountId, "participant-profiles", mid, merged);
      profileTargets.push({ mid, raw: merged });
      savedProfiles++;
    }
    if (selfMid) profileTargets.push({ mid: selfMid, raw: selfRaw });

    onProgress(`保存済みと異なるアイコン画像を確認: 最大${profileTargets.length}人`);
    const imageResult = await captureProfileImages(db, accountId, profileTargets, mediaRoot, onProgress, "profile-images");
    for (const target of profileTargets) {
      const avatarPath = profileImagePath(target.raw, "avatar");
      if (!avatarPath) setCoverage(db, accountId, `profile-image:${target.mid}`, "not_available", "LINE profile APIs returned no picturePath or thumbnailUrl");
      else setCoverage(db, accountId, `profile-image:${target.mid}`, imageResult.failed ? "partial" : "complete", `profile path available; new snapshots=${imageResult.saved}`);
    }
    const backgrounds = await captureProfileBackgrounds(client, db, accountId, profileTargets, mediaRoot, onProgress);
    for (const target of profileTargets) {
      const targetProfile = targetProfiles.get(target.mid) ?? null;
      const legacyContact = legacyContacts.get(target.mid) ?? null;
      const homeCover = db.query("SELECT raw_json FROM extras WHERE account_id=? AND scope=? AND record_id=?").get(accountId, "profile-backgrounds", target.mid) as { raw_json?: string } | null;
      const observedAt = Date.now();
      saveExtra(db, accountId, "profile-history", `${target.mid}:${observedAt}`, {
        mid: target.mid,
        observedAt,
        contactProfile: target.raw,
        targetProfile,
        legacyContact,
        homeCover: homeCover?.raw_json ? JSON.parse(homeCover.raw_json) : null,
      });
      const failed = failures.get(target.mid) ?? [];
      const coverStatus = (db.query("SELECT status FROM coverage WHERE account_id=? AND scope=?").get(accountId, `profile-background:${target.mid}`) as { status?: string } | null)?.status;
      setCoverage(db, accountId, `profile-full:${target.mid}`, failed.length ? "partial" : "complete", `observedAt=${observedAt}; fields=${Object.keys(target.raw).length}; targetProfile=${Boolean(targetProfile)}; legacyContact=${Boolean(legacyContact)}; avatarPath=${Boolean(profileImagePath(target.raw, "avatar"))}; homeCover=${coverStatus ?? "unknown"}; ${failed.join("; ")}`);
    }
    return { profiles: savedProfiles, targets: profileTargets.length, apiFailures: [...failures.values()].reduce((sum, values) => sum + values.length, 0), avatarChecks: imageResult.attempted, avatarSaved: imageResult.saved, avatarFailed: imageResult.failed, backgrounds };
  } finally {
    db.close();
  }
}

function restoreMessageBuffers(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (!Array.isArray(value) && (value as { type?: unknown }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data)) {
    return Buffer.from((value as { data: number[] }).data);
  }
  if (Array.isArray(value)) return value.map(restoreMessageBuffers);
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, restoreMessageBuffers(child)]));
}

export async function recoverArchivedEncryptedMedia(base: BaseClient, accountId: string, archivePath: string, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}) {
  const db = openArchive(archivePath);
  let recovered = 0;
  let failed = 0;
  try {
    const rows = db.query(`SELECT em.chat_mid,em.message_id,em.path,em.content_type,m.raw_json
      FROM encrypted_media em JOIN messages m
      ON m.account_id=em.account_id AND m.chat_mid=em.chat_mid AND m.message_id=em.message_id
      WHERE em.account_id=? ORDER BY em.observed_at`).all(accountId) as Array<{ chat_mid: string; message_id: string; path: string; content_type: string; raw_json: string }>;
    const pending = rows.filter((row) => !hasMedia(db, accountId, row.chat_mid, row.message_id));
    onProgress(`保存済みE2EEメディアのローカル復号: ${pending.length}件（LINEへの通信なし）`);
    const tempRoot = join(mediaRoot, accountId, "recovery-tmp");
    await mkdir(tempRoot, { recursive: true });
    for (const [index, row] of pending.entries()) {
      const tempPath = join(tempRoot, `${row.message_id}-${crypto.randomUUID()}.partial`);
      try {
        const raw = restoreMessageBuffers(JSON.parse(row.raw_json)) as Message;
        const decrypted = await base.e2ee.decryptE2EEDataMessage(raw);
        const keyMaterial = typeof decrypted.keyMaterial === "string" ? decrypted.keyMaterial : "";
        if (!keyMaterial) throw new Error("E2EE message has no media key material");
        const keyBytes = Buffer.from(keyMaterial, "base64");
        if (keyBytes.byteLength !== 32) throw new Error("E2EE media key material is invalid");
        const keys = await base.e2ee.deriveKeyMaterial(keyBytes);
        const stream = Readable.toWeb(createReadStream(row.path)) as ReadableStream<Uint8Array>;
        const response = new Response(stream, { headers: { "content-type": row.content_type } });
        const isVideo = messageMediaType(raw.contentType) === "VIDEO";
        const result = await decryptE2eeMediaResponseToFile(response, tempPath, keys, 512 * 1024 * 1024, undefined, undefined, isVideo);
        await saveMediaFromPath(db, accountId, row.chat_mid, row.message_id, row.content_type, result.path, mediaRoot);
        setCoverage(db, accountId, `message-media:${row.chat_mid}:${row.message_id}`, "complete", `decrypted locally from archived E2EE bytes (${result.size} bytes)`);
        recovered++;
      } catch (error) {
        failed++;
        setCoverage(db, accountId, `message-media:${row.chat_mid}:${row.message_id}`, "retryable", `local E2EE recovery: ${String(error).slice(0, 180)}`);
      } finally {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
      if ((index + 1) % 5 === 0 || index + 1 === pending.length) onProgress(`ローカル復号: ${index + 1}/${pending.length}件（復号${recovered}・未解決${failed}）`);
    }
    refreshMessageMediaCoverage(db, accountId);
    return { attempted: pending.length, recovered, failed };
  } finally {
    db.close();
  }
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) throw new Error("encrypted media response has no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new Error(`encrypted media exceeds ${maxBytes} byte safety limit`);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function messageMediaType(value: unknown): string | null {
  if (typeof value === "string") {
    const type = value.toUpperCase();
    return ["IMAGE", "VIDEO", "AUDIO", "FILE"].includes(type) ? type : null;
  }
  return ({ 1: "IMAGE", 2: "VIDEO", 3: "AUDIO", 14: "FILE" } as Record<number, string>)[Number(value)] ?? null;
}

function mediaWasUnsent(raw: Message): boolean {
  const metadata = raw.contentMetadata as Record<string, unknown> | undefined;
  return String(metadata?.UNSENT ?? "").toLowerCase() === "true";
}

type OpenChatHistoryState = { syncToken?: string; continuationToken?: string; pageSyncToken?: string; finished?: boolean; pages?: number; messages?: number };

function squareEventMessages(event: Record<string, any>): Array<{ raw: Record<string, any>; squareMessage: Record<string, any>; senderName: string; isSelf: boolean }> {
  const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, any> : {};
  const out: Array<{ raw: Record<string, any>; squareMessage: Record<string, any>; senderName: string; isSelf: boolean }> = [];
  for (const [key, isSelf] of [["sendMessage", true], ["receiveMessage", false], ["notificationMessage", false], ["mutateMessage", false], ["threadMessage", false]] as const) {
    const container = payload[key];
    const squareMessage = container?.squareMessage;
    const raw = squareMessage?.message;
    if (!raw || typeof raw !== "object" || raw.id == null) continue;
    out.push({ raw: { ...raw }, squareMessage, senderName: typeof container.senderDisplayName === "string" ? container.senderDisplayName : "", isSelf });
  }
  return out;
}

async function saveSquareEvents(client: Client, db: ReturnType<typeof openArchive>, accountId: string, chatMid: string, events: Array<Record<string, any>>, mediaRoot: string) {
  let newMessages = 0, mediaSaved = 0, mediaFailed = 0;
  for (const event of events) {
    const eventKey = String(event.syncToken || `${event.createdTime}:${event.type}`);
    saveExtra(db, accountId, `openchat:events:${chatMid}`, eventKey, event);
    for (const item of squareEventMessages(event)) {
      const messageId = String(item.raw.id);
      const isNew = !hasMessage(db, accountId, chatMid, messageId);
      const raw = {
        ...item.raw,
        _openchat: {
          senderDisplayName: item.senderName,
          isSelf: item.isSelf,
          eventType: String(event.type),
          eventCreatedTime: Number(event.createdTime ?? 0),
          syncToken: event.syncToken,
          squareMessageRevision: item.squareMessage.squareMessageRevision,
          fromType: item.squareMessage.fromType,
          state: item.squareMessage.state,
          threadInfo: item.squareMessage.threadInfo,
        },
      };
      mergeMessages(db, [{
        accountId,
        chatMid,
        messageId,
        sentAt: Number(item.raw.createdTime ?? event.createdTime ?? 0),
        text: String(item.raw.text ?? ""),
        metadata: item.raw.contentMetadata,
        raw,
      }], "");
      if (isNew) newMessages++;
      if (messageMediaType(item.raw.contentType) && !hasMedia(db, accountId, chatMid, messageId)) {
        try {
          const blob = await new SquareMessage({ client, raw: item.squareMessage as never }).getData();
          await saveMedia(db, accountId, chatMid, messageId, blob.type || String(item.raw.contentType), new Uint8Array(await blob.arrayBuffer()), mediaRoot);
          setCoverage(db, accountId, `message-media:${chatMid}:${messageId}`, "complete");
          mediaSaved++;
        } catch (error) {
          mediaFailed++;
          setCoverage(db, accountId, `message-media:${chatMid}:${messageId}`, "retryable", String(error).slice(0, 200));
          rethrowIfLineSafetyStop(error);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }
  return { newMessages, mediaSaved, mediaFailed };
}

export async function collectOpenChatHistory(client: Client, accountId: string, archivePath: string, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}) {
  const db = openArchive(archivePath);
  let totalPages = 0, totalEvents = 0, totalMessages = 0, mediaSaved = 0, mediaFailed = 0;
  try {
    const rows = db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope='openchat:chats' ORDER BY record_id").all(accountId) as Array<{ record_id: string; raw_json: string }>;
    const chats = rows.map((row) => ({ mid: row.record_id, raw: JSON.parse(row.raw_json) as Record<string, any> }));
    if (!chats.length) {
      onProgress("OpenChat履歴: 保存済みOpenChatがありません");
      return { chats: 0, pages: 0, events: 0, messages: 0, mediaSaved: 0, mediaFailed: 0 };
    }
    saveConversations(db, accountId, chats.map(({ mid, raw }) => ({ mid, raw: { ...raw, type: "OPENCHAT", chatName: raw.name ?? "OpenChat", picturePath: "", _squareType: raw.type } })));
    onProgress(`OpenChat履歴: ${chats.length}件を差分・古い順に取得`);
    for (const [chatIndex, chat] of chats.entries()) {
      const stateScope = `openchat:history-state:${chat.mid}`;
      const stateRow = db.query("SELECT raw_json FROM extras WHERE account_id=? AND scope=? AND record_id='state'").get(accountId, stateScope) as { raw_json?: string } | null;
      let state = stateRow?.raw_json ? JSON.parse(stateRow.raw_json) as OpenChatHistoryState : {};
      let syncToken = state.syncToken ?? "";
      let pageSyncToken = state.pageSyncToken ?? syncToken;
      let continuationToken = state.finished ? "" : state.continuationToken ?? "";
      let pages = state.pages ?? 0;
      let messageCount = state.messages ?? 0;
      let chatEvents = 0, chatNewMessages = 0, chatMediaSaved = 0, chatMediaFailed = 0;
      try {
        if (state.finished && syncToken) {
          let cursor = "";
          do {
            const response = await client.base.square.fetchSquareChatEvents({ squareChatMid: chat.mid, direction: "FORWARD", syncToken, continuationToken: cursor || undefined, limit: 100 });
            const events = response.events ?? [];
            const saved = await saveSquareEvents(client, db, accountId, chat.mid, events as Array<Record<string, any>>, mediaRoot);
            chatEvents += events.length; chatNewMessages += saved.newMessages; chatMediaSaved += saved.mediaSaved; chatMediaFailed += saved.mediaFailed;
            totalEvents += events.length; totalMessages += saved.newMessages; mediaSaved += saved.mediaSaved; mediaFailed += saved.mediaFailed;
            cursor = response.continuationToken ?? "";
            syncToken = response.syncToken ?? syncToken;
            if (cursor) await new Promise((resolve) => setTimeout(resolve, 800));
          } while (cursor);
          state = { ...state, syncToken, continuationToken: "", pageSyncToken: syncToken, finished: true, messages: messageCount + chatNewMessages };
          saveExtra(db, accountId, stateScope, "state", state);
          setCoverage(db, accountId, `openchat:${chat.mid}`, chatMediaFailed ? "partial" : "complete", `incrementalEvents=${chatEvents}; newMessages=${chatNewMessages}; mediaSaved=${chatMediaSaved}; mediaFailed=${chatMediaFailed}`);
          onProgress(`OpenChat ${chatIndex + 1}/${chats.length} ${chat.raw.name ?? chat.mid}: 差分${chatNewMessages}件`);
          continue;
        }
        if (!syncToken) {
          const seed = await client.base.square.fetchSquareChatEvents({ squareChatMid: chat.mid, direction: "FORWARD", limit: 1 });
          syncToken = seed.syncToken ?? "";
          const seedEvents = seed.events ?? [];
          const saved = await saveSquareEvents(client, db, accountId, chat.mid, seedEvents as Array<Record<string, any>>, mediaRoot);
          chatEvents += seedEvents.length; chatNewMessages += saved.newMessages; chatMediaSaved += saved.mediaSaved; chatMediaFailed += saved.mediaFailed;
          totalEvents += seedEvents.length; totalMessages += saved.newMessages; mediaSaved += saved.mediaSaved; mediaFailed += saved.mediaFailed;
          messageCount += saved.newMessages;
        }
        let cursor = continuationToken;
        let requestSyncToken = pageSyncToken || syncToken;
        let finished = false;
        while (!finished) {
          const response = await client.base.square.fetchSquareChatEvents({ squareChatMid: chat.mid, direction: "BACKWARD", syncToken: requestSyncToken, continuationToken: cursor || undefined, limit: 100 });
          const events = response.events ?? [];
          pages++; totalPages++;
          const saved = await saveSquareEvents(client, db, accountId, chat.mid, events as Array<Record<string, any>>, mediaRoot);
          chatEvents += events.length; chatNewMessages += saved.newMessages; chatMediaSaved += saved.mediaSaved; chatMediaFailed += saved.mediaFailed;
          totalEvents += events.length; totalMessages += saved.newMessages; mediaSaved += saved.mediaSaved; mediaFailed += saved.mediaFailed;
          messageCount += saved.newMessages;
          cursor = response.continuationToken ?? "";
          requestSyncToken = response.syncToken ?? requestSyncToken;
          finished = !cursor || events.length === 0;
          state = { syncToken, continuationToken: cursor, pageSyncToken: requestSyncToken, finished, pages, messages: messageCount };
          saveExtra(db, accountId, stateScope, "state", state);
          setCoverage(db, accountId, `openchat:${chat.mid}`, finished && !chatMediaFailed ? "complete" : "partial", `historyPages=${pages}; events=${chatEvents}; newMessages=${chatNewMessages}; mediaSaved=${chatMediaSaved}; mediaFailed=${chatMediaFailed}; continuation=${Boolean(cursor)}`);
          onProgress(`OpenChat ${chatIndex + 1}/${chats.length} ${chat.raw.name ?? chat.mid}: ${pages}ページ・新規${chatNewMessages}件・添付${chatMediaSaved}保存/${chatMediaFailed}失敗${finished ? "・履歴終端" : ""}`);
          if (!finished) await new Promise((resolve) => setTimeout(resolve, 800));
        }
        state = { syncToken, continuationToken: "", pageSyncToken: syncToken, finished: true, pages, messages: messageCount };
        saveExtra(db, accountId, stateScope, "state", state);
      } catch (error) {
        setCoverage(db, accountId, `openchat:${chat.mid}`, "partial", `history sync stopped: ${String(error).slice(0, 200)}`);
        rethrowIfLineSafetyStop(error);
      }
      if (chatIndex + 1 < chats.length) await new Promise((resolve) => setTimeout(resolve, 800));
    }
    refreshMessageMediaCoverage(db, accountId);
    return { chats: chats.length, pages: totalPages, events: totalEvents, messages: totalMessages, mediaSaved, mediaFailed };
  } finally {
    db.close();
  }
}

/** Repairs failed message decryptions and message media using already archived raw messages. */
export async function repairArchive(client: Client, accountId: string, archivePath: string, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}, options: { retryMedia?: boolean; retryProfiles?: boolean; preserveEncryptedMedia?: boolean } = {}) {
  const db = openArchive(archivePath);
  try {
    const archivedMediaRecovery = await recoverArchivedEncryptedMedia(client.base, accountId, archivePath, mediaRoot, onProgress);
    const undecrypted = db.query(`SELECT chat_mid,message_id,raw_json FROM messages
      WHERE account_id=? AND instr(COALESCE(raw_json,''),?)>0 ORDER BY sent_at`)
      .all(accountId, '"_archiveDecryptionError"') as Array<{ chat_mid: string; message_id: string; raw_json: string }>;
    let decryptedCount = 0;
    let decryptFailed = 0;
    const failedDecryptContexts = new Set<string>();
    onProgress(`復号修復: 未復号${undecrypted.length}件を保存済みデータから再試行`);
    for (const [index, row] of undecrypted.entries()) {
      const raw = restoreMessageBuffers(JSON.parse(row.raw_json)) as Message & { _archiveDecryptionError?: string };
      const chunks = raw.chunks ?? [];
      const receiverChunk = chunks[4] as unknown;
      const senderChunk = chunks[3] as unknown;
      const bytes = (value: unknown) => value instanceof Uint8Array ? value : typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.alloc(0);
      const numericId = (value: unknown) => [...bytes(value)].reduce((total, byte) => total * 256 + byte, 0);
      const senderMid = typeof raw.from === "string" ? raw.from : "";
      const keyContext = `${row.chat_mid}:${numericId(receiverChunk)}:${senderMid}:${numericId(senderChunk)}`;
      if (failedDecryptContexts.has(keyContext)) {
        decryptFailed++;
        continue;
      }
      try {
        const message = await TalkMessage.fromRawTalk(raw, client);
        delete (message.raw as Message & { _archiveDecryptionError?: string })._archiveDecryptionError;
        mergeMessages(db, [{
          accountId,
          chatMid: row.chat_mid,
          messageId: row.message_id,
          sentAt: Number(message.raw.createdTime ?? message.raw.deliveredTime ?? 0),
          text: message.text ?? "",
          metadata: message.raw.contentMetadata,
          raw: message.raw,
        }], "");
        decryptedCount++;
      } catch (error) {
        decryptFailed++;
        failedDecryptContexts.add(keyContext);
        setCoverage(db, accountId, `decrypt:${row.chat_mid}:${row.message_id}`, "retryable", String(error).slice(0, 220));
        rethrowIfLineSafetyStop(error);
      }
      if ((index + 1) % 5 === 0 || index + 1 === undecrypted.length) onProgress(`復号修復: ${index + 1}/${undecrypted.length}件（成功${decryptedCount}・未解決${decryptFailed}）`);
      if (index + 1 < undecrypted.length) await new Promise((resolve) => setTimeout(resolve, 350));
    }
    const remainingByChat = db.query(`SELECT chat_mid,COUNT(*) AS n FROM messages
      WHERE account_id=? AND instr(COALESCE(raw_json,''),?)>0 GROUP BY chat_mid`)
      .all(accountId, '"_archiveDecryptionError"') as Array<{ chat_mid: string; n: number }>;
    for (const row of remainingByChat) setCoverage(db, accountId, `chat:${row.chat_mid}`, "partial", `undecrypted=${row.n}; repairAttempted=${undecrypted.length}`);
    if (!remainingByChat.length && undecrypted.length) {
      const chats = db.query("SELECT mid FROM conversations WHERE account_id=?").all(accountId) as Array<{ mid: string }>;
      for (const chat of chats) setCoverage(db, accountId, `chat:${chat.mid}`, "complete", "undecrypted=0 after local repair");
    }

    const allRows = db.query("SELECT chat_mid,message_id,raw_json FROM messages WHERE account_id=? ORDER BY sent_at").all(accountId) as Array<{ chat_mid: string; message_id: string; raw_json: string }>;
    const missingMedia: Array<{ chatMid: string; messageId: string; raw: Message }> = [];
    const missingEncryptedMedia: Array<{ chatMid: string; messageId: string; raw: Message }> = [];
    let previouslyFailedMedia = 0;
    let unavailableMedia = 0;
    const senders = new Set<string>();
    for (const row of allRows) {
      const raw = restoreMessageBuffers(JSON.parse(row.raw_json)) as Message;
      const from = typeof raw.from === "string" ? raw.from : "";
      if (from) senders.add(from);
      if (messageMediaType(raw.contentType) && !hasMedia(db, accountId, row.chat_mid, row.message_id)) {
        const priorFailure = db.query("SELECT status,detail FROM coverage WHERE account_id=? AND scope=?")
          .get(accountId, `message-media:${row.chat_mid}:${row.message_id}`) as { status: string; detail: string | null } | null;
        if (mediaWasUnsent(raw)) {
          setCoverage(db, accountId, `message-media:${row.chat_mid}:${row.message_id}`, "unavailable", "LINE history marks this message UNSENT; media bytes are no longer served");
          unavailableMedia++;
          continue;
        }
        if (priorFailure?.status === "retryable" && priorFailure.detail?.includes("E2EE media authentication failed") && options.preserveEncryptedMedia) {
          const savedEncrypted = db.query("SELECT 1 FROM encrypted_media WHERE account_id=? AND chat_mid=? AND message_id=? LIMIT 1").get(accountId, row.chat_mid, row.message_id);
          if (!savedEncrypted) missingEncryptedMedia.push({ chatMid: row.chat_mid, messageId: row.message_id, raw });
          if (!options.retryMedia) { previouslyFailedMedia++; continue; }
        }
        if (priorFailure && priorFailure.status !== "complete" && !options.retryMedia) { previouslyFailedMedia++; continue; }
        missingMedia.push({ chatMid: row.chat_mid, messageId: row.message_id, raw });
      }
    }
    let mediaSaved = 0;
    let mediaFailed = 0;
    onProgress(`メディア修復: 新規試行${missingMedia.length}件（取得不能${unavailableMedia}・以前の失敗${previouslyFailedMedia}件は除外${options.retryMedia ? "・再試行指定あり" : ""}）`);
    for (const [index, row] of missingMedia.entries()) {
      try {
        const message = new TalkMessage({ client, raw: row.raw });
        const blob = await message.getData();
        await saveMedia(db, accountId, row.chatMid, row.messageId, String(row.raw.contentType), new Uint8Array(await blob.arrayBuffer()), mediaRoot);
        setCoverage(db, accountId, `message-media:${row.chatMid}:${row.messageId}`, "complete");
        mediaSaved++;
      } catch (error) {
        mediaFailed++;
        setCoverage(db, accountId, `message-media:${row.chatMid}:${row.messageId}`, "retryable", String(error).slice(0, 220));
        rethrowIfLineSafetyStop(error);
      }
      if ((index + 1) % 10 === 0 || index + 1 === missingMedia.length) onProgress(`メディア修復: ${index + 1}/${missingMedia.length}件（保存${mediaSaved}・取得不可${mediaFailed}）`);
      if (index + 1 < missingMedia.length) await new Promise((resolve) => setTimeout(resolve, 500));
    }

    let encryptedMediaSaved = 0;
    let encryptedMediaFailed = 0;
    const obs = client.base.obs as unknown as {
      prepareE2eeMediaDownload: (message: Message) => Promise<{ oid: string; obsPath: string; talkMeta: string; keyMaterial: string; fileName: string } | null>;
      downloadObjectResponseForService: (options: { obsPath: string; oid: string; addHeaders?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;
    };
    onProgress(`E2EE未復号メディア保存: ${missingEncryptedMedia.length}件を暗号化状態のまま逐次保存`);
    for (const [index, row] of missingEncryptedMedia.entries()) {
      try {
        const context = await obs.prepareE2eeMediaDownload(row.raw);
        if (!context) throw new Error("E2EE media metadata is unavailable");
        const response = await obs.downloadObjectResponseForService({
          oid: context.oid,
          obsPath: context.obsPath,
          addHeaders: { "X-Talk-Meta": context.talkMeta },
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          const error = new Error(`encrypted media download failed: HTTP ${response.status}`);
          rethrowIfLineSafetyStop(error);
          throw error;
        }
        const maxEncryptedMediaBytes = 512 * 1024 * 1024;
        const declaredLength = Number(response.headers.get("content-length") ?? 0);
        if (declaredLength > maxEncryptedMediaBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`encrypted media exceeds ${maxEncryptedMediaBytes} byte safety limit: ${declaredLength}`);
        }
        const bytes = await readBoundedBody(response, maxEncryptedMediaBytes);
        if (!bytes.length) throw new Error("encrypted media body is empty");
        const mime = response.headers.get("content-type")?.split(";")[0] || "application/octet-stream";
        await saveEncryptedMedia(db, accountId, row.chatMid, row.messageId, mime, bytes, mediaRoot);
        setCoverage(db, accountId, `message-media:${row.chatMid}:${row.messageId}`, "encrypted_saved", `E2EE media authentication failed; encrypted bytes archived (${bytes.byteLength} bytes, ${mime})`);
        encryptedMediaSaved++;
      } catch (error) {
        encryptedMediaFailed++;
        rethrowIfLineSafetyStop(error);
        setCoverage(db, accountId, `message-media:${row.chatMid}:${row.messageId}`, "retryable", String(error).slice(0, 220));
      }
      if ((index + 1) % 5 === 0 || index + 1 === missingEncryptedMedia.length) onProgress(`E2EE未復号メディア保存: ${index + 1}/${missingEncryptedMedia.length}件（暗号化保存${encryptedMediaSaved}・失敗${encryptedMediaFailed}）`);
      if (index + 1 < missingEncryptedMedia.length) await new Promise((resolve) => setTimeout(resolve, 800));
    }

    const selfMid = client.base.profile?.mid ?? "";
    const knownSenders = new Set((db.query("SELECT mid FROM contacts WHERE account_id=?").all(accountId) as Array<{ mid: string }>).map((row) => row.mid));
    const knownParticipants = new Set((db.query("SELECT record_id FROM extras WHERE account_id=? AND scope=?").all(accountId, "participant-profiles") as Array<{ record_id: string }>).map((row) => row.record_id));
    const peerRows = db.query("SELECT mid,raw_json FROM conversations WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>;
    for (const row of peerRows) {
      const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
      if (raw.type === "PEER" || raw.type === 2) senders.add(row.mid);
    }
    const unknownSenders = [...senders].filter((mid) => {
      if (mid === selfMid || knownSenders.has(mid) || knownParticipants.has(mid)) return false;
      const priorFailure = db.query("SELECT 1 FROM coverage WHERE account_id=? AND scope=? AND status='partial'").get(accountId, `participant:${mid}`);
      return options.retryProfiles || !priorFailure;
    });
    let participantsSaved = 0;
    onProgress(`送信者プロフィール: 友だち一覧にない${unknownSenders.length}人を確認`);
    for (const [index, mid] of unknownSenders.entries()) {
      try {
        const user = await client.getUser(mid);
        saveExtra(db, accountId, "participant-profiles", mid, user.raw);
        await captureProfileImages(db, accountId, [{ mid, raw: user.raw as Record<string, unknown> }], mediaRoot, onProgress);
        participantsSaved++;
      } catch (error) {
        rethrowIfLineSafetyStop(error);
        setCoverage(db, accountId, `participant:${mid}`, "partial", String(error).slice(0, 220));
      }
      if ((index + 1) % 5 === 0 || index + 1 === unknownSenders.length) onProgress(`送信者プロフィール: ${index + 1}/${unknownSenders.length}人（保存${participantsSaved}）`);
      if (index + 1 < unknownSenders.length) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (unknownSenders.length) setCoverage(db, accountId, "participant-profiles", participantsSaved === unknownSenders.length ? "complete" : "partial", `requested=${unknownSenders.length}; saved=${participantsSaved}`);
    const backgroundTargets = db.query("SELECT mid,raw_json FROM contacts WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>;
    for (const row of db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=?").all(accountId, "participant-profiles") as Array<{ record_id: string; raw_json: string }>) {
      backgroundTargets.push({ mid: row.record_id, raw_json: row.raw_json });
    }
    const ownProfileRow = db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null;
    if (ownProfileRow?.raw_json) {
      const ownRaw = JSON.parse(ownProfileRow.raw_json) as Record<string, unknown>;
      if (typeof ownRaw.mid === "string") backgroundTargets.push({ mid: ownRaw.mid, raw_json: ownProfileRow.raw_json });
    }
    const profileBackgrounds = await captureProfileBackgrounds(client, db, accountId, backgroundTargets.map((row) => ({ mid: row.mid, raw: JSON.parse(row.raw_json) as Record<string, unknown> })), mediaRoot, onProgress);
    refreshMessageMediaCoverage(db, accountId);
    return { decryptAttempted: undecrypted.length, decrypted: decryptedCount, decryptFailed, mediaAttempted: missingMedia.length, mediaSaved, mediaFailed, mediaUnavailable: unavailableMedia, encryptedMediaAttempted: missingEncryptedMedia.length, encryptedMediaSaved, encryptedMediaFailed, archivedMediaRecovery, participantsRequested: unknownSenders.length, participantsSaved, profileBackgrounds };
  } finally {
    db.close();
  }
}

export async function collectAccount(client: Client, accountId: string, archivePath: string, pagesPerChat = 1, mediaRoot = `${archivePath}.media`, onProgress: (message: string) => void = () => {}, skipAlbumChatMids: ReadonlySet<string> = new Set(), skipAlbumsOver?: number) {
  if (!(pagesPerChat === Infinity || (Number.isInteger(pagesPerChat) && pagesPerChat >= 1 && pagesPerChat <= 20))) throw new Error("pagesPerChat must be 1..20 or Infinity");
  if (skipAlbumsOver !== undefined && (!Number.isInteger(skipAlbumsOver) || skipAlbumsOver < 1)) throw new Error("skipAlbumsOver must be a positive integer");
  const db = openArchive(archivePath);
  try {
    onProgress("進行中: プロフィール・友だち・参加トークを取得");
    const profile = await client.getMyProfile();
    const users = await client.fetchUsers();
    const chats = await client.fetchJoinedChats();
    db.query("INSERT OR REPLACE INTO account_profile VALUES(?,?,?)").run(accountId, serializeArchiveJson(profile), Date.now());
    saveContacts(db, accountId, users.map((user) => ({ mid: user.mid, raw: user.raw })));
    saveConversations(db, accountId, chats.map((chat) => ({ mid: chat.mid, raw: chat.raw })));
    setCoverage(db, accountId, "profile", "complete");
    setCoverage(db, accountId, "contacts", "complete", String(users.length));
    setCoverage(db, accountId, "conversations", "complete", String(chats.length));
    onProgress(`完了: 友だち${users.length} / 参加トーク${chats.length}`);
    onProgress("進行中: プロフィール画像を確認し、変更分を日時付き保存");
    await captureProfileImages(db, accountId, [
      ...(profile.mid ? [{ mid: profile.mid, raw: profile as Record<string, unknown> }] : []),
      ...users.map((user) => ({ mid: user.mid, raw: user.raw as Record<string, unknown> })),
    ], mediaRoot, onProgress);
    await captureProfileBackgrounds(client, db, accountId, [
      ...(profile.mid ? [{ mid: profile.mid, raw: profile as Record<string, unknown> }] : []),
      ...users.map((user) => ({ mid: user.mid, raw: user.raw as Record<string, unknown> })),
    ], mediaRoot, onProgress);
    onProgress("進行中: OpenChat一覧・メンバー・ノートを取得");
    try {
      const squares = await client.fetchJoinedSquares();
      const squareChats = await client.fetchJoinedSquareChats();
      for (const square of squares) saveExtra(db, accountId, "openchat:squares", square.mid, square.raw);
      for (const squareChat of squareChats) {
        saveExtra(db, accountId, "openchat:chats", squareChat.raw.squareChatMid, squareChat.raw);
        try {
          saveExtra(db, accountId, `openchat:members:${squareChat.raw.squareChatMid}`, "snapshot", await squareChat.getMembers());
          setCoverage(db, accountId, `openchat:${squareChat.raw.squareChatMid}`, "partial", "metadata and members saved; historical message pagination is not exposed by current client");
        } catch (error) {
          setCoverage(db, accountId, `openchat:${squareChat.raw.squareChatMid}`, "partial", String(error).slice(0, 240));
          rethrowIfLineSafetyStop(error);
        }
      }
      setCoverage(db, accountId, "openchat:list", "complete", `squares=${squares.length};chats=${squareChats.length}`);
    } catch (error) { rethrowIfLineSafetyStop(error); setCoverage(db, accountId, "openchat:list", "unsupported_or_denied", String(error).slice(0, 240)); }
    await collectOpenChatHistory(client, accountId, archivePath, mediaRoot, onProgress);
    const ownHome = `u${client.base.profile?.mid ?? ""}`;
    try {
      const notes = await client.base.timeline.listPost({ homeId: ownHome, sourceType: "TIMELINE", postLimit: 100 });
      saveExtra(db, accountId, "notes:self", "snapshot", notes);
      setCoverage(db, accountId, "notes:self", "complete");
    } catch (error) { rethrowIfLineSafetyStop(error); setCoverage(db, accountId, "notes:self", "partial", String(error).slice(0, 240)); }
    for (const [index, chat] of chats.entries()) {
      const isPeerChat = chat.raw.type === "PEER" || chat.raw.type === 2;
      if (isPeerChat) {
        setCoverage(db, accountId, `notes:${chat.mid}`, "not_applicable", "1:1 chats do not have group notes");
        setCoverage(db, accountId, `albums:${chat.mid}`, "not_applicable", "1:1 chats do not have group albums");
        onProgress(`個人トーク付属情報をスキップ: ${index + 1}/${chats.length}（メッセージ取得対象）`);
        continue;
      }
      onProgress(`進行中: トーク付属情報 ${index + 1}/${chats.length}`);
      onProgress(`取得中: トーク ${index + 1}/${chats.length} ノート`);
      try {
        const notes = await client.base.timeline.listPost({ homeId: `g${chat.mid}`, sourceType: "GROUPHOME", postLimit: 100 });
        saveExtra(db, accountId, `notes:${chat.mid}`, "snapshot", notes);
        setCoverage(db, accountId, `notes:${chat.mid}`, "complete");
      } catch (error) { rethrowIfLineSafetyStop(error); setCoverage(db, accountId, `notes:${chat.mid}`, "unsupported_or_denied", String(error).slice(0, 240)); }
      if (skipAlbumChatMids.has(chat.mid)) {
        setCoverage(db, accountId, `albums:${chat.mid}`, "skipped_by_request", "albums skipped for this chat by CLI option");
        onProgress(`アルバムをスキップ: トーク ${index + 1}/${chats.length}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      try {
        let cursor: string | undefined;
        let albumPages = 0;
        let largeAlbumsSkipped = 0;
        const seenAlbumCursors = new Set<string>();
        do {
          onProgress(`取得中: トーク ${index + 1}/${chats.length} アルバム一覧`);
          const response = await client.base.album.list({ chatId: chat.mid, ...(cursor ? { cursor } : {}), signal: AbortSignal.timeout(60_000) });
          const albums = response.result?.albums ?? [];
          onProgress(`取得: トーク ${index + 1}/${chats.length} アルバム${albums.length}件`);
          for (const [albumIndex, album] of albums.entries()) {
            saveExtra(db, accountId, `album:${chat.mid}`, String(album.albumId), album);
            if (skipAlbumsOver !== undefined && Number(album.photoCount ?? 0) >= skipAlbumsOver) {
              largeAlbumsSkipped++;
              setCoverage(db, accountId, `album:${chat.mid}:${album.albumId}`, "skipped_by_size", `photoCount=${album.photoCount}; threshold=${skipAlbumsOver}`);
              onProgress(`巨大アルバムをスキップ: トーク ${index + 1}/${chats.length} アルバム ${albumIndex + 1}/${albums.length} (${album.photoCount}件)`);
              continue;
            }
            let photoCursor: string | undefined;
            let photoPages = 0;
            const seenPhotoCursors = new Set<string>();
            do {
              const photosResponse = await client.base.album.photos({ chatId: chat.mid, albumId: album.albumId, ...(photoCursor ? { cursor: photoCursor } : {}), signal: AbortSignal.timeout(60_000) });
              const photos = photosResponse.result?.photos ?? [];
              photoPages++;
              onProgress(`取得: トーク ${index + 1}/${chats.length} アルバム ${albumIndex + 1}/${albums.length} 写真ページ${photoPages} (${photos.length}件)`);
              for (const [photoIndex, photo] of photos.entries()) {
                saveExtra(db, accountId, `album:${chat.mid}:${album.albumId}`, String(photo.photoId ?? photo.id ?? photo.oid), photo);
                const oid = photo.obsResourceId?.oid ?? photo.oid;
                if (oid) {
                  const mediaId = `album-${album.albumId}-${photo.photoId ?? photo.id ?? oid}`;
                  if (hasMedia(db, accountId, chat.mid, mediaId)) {
                    if ((photoIndex + 1) % 10 === 0 || photoIndex + 1 === photos.length) onProgress(`既存メディアを再利用: 写真${photoIndex + 1}/${photos.length}`);
                    continue;
                  }
                  try {
                    if ((photoIndex + 1) % 10 === 1 || photoIndex + 1 === photos.length) onProgress(`取得中: アルバム写真${photoIndex + 1}/${photos.length}`);
                    const res = await client.base.album.download({ chatId: chat.mid, albumId: album.albumId, oid, mediaType: photo.resourceType === "VIDEO" ? "video" : "image", signal: AbortSignal.timeout(60_000) });
                    await saveMedia(db, accountId, chat.mid, mediaId, photo.resourceType ?? "IMAGE", new Uint8Array(await res.arrayBuffer()), mediaRoot);
                    await new Promise((resolve) => setTimeout(resolve, 400));
                  } catch (error) {
                    setCoverage(db, accountId, `media:${chat.mid}:${oid}`, "retryable", String(error).slice(0, 240));
                    onProgress(`取得保留: アルバム写真${photoIndex + 1}/${photos.length} (${String(error).slice(0, 100)})`);
                    rethrowIfLineSafetyStop(error);
                  }
                }
              }
              const nextPhotoCursor = nextPageCursor(photoCursor, photosResponse.result?.nextCursor, photos.length, seenPhotoCursors);
              if (photosResponse.result?.nextCursor && !nextPhotoCursor) onProgress("写真ページ終端: 空ページまたはカーソル重複");
              photoCursor = photoPages < 100 ? nextPhotoCursor : undefined;
              if (photoPages === 100 && nextPhotoCursor) onProgress("写真ページ上限100に到達");
            } while (photoCursor);
          }
          const nextAlbumCursor = nextPageCursor(cursor, response.result?.nextCursor, albums.length, seenAlbumCursors);
          if (response.result?.nextCursor && !nextAlbumCursor) onProgress("アルバムページ終端: 空ページまたはカーソル重複");
          cursor = nextAlbumCursor;
          albumPages++;
        } while (cursor && albumPages < 100);
        setCoverage(db, accountId, `albums:${chat.mid}`, largeAlbumsSkipped ? "partial" : "complete", largeAlbumsSkipped ? `skippedBySize=${largeAlbumsSkipped}; threshold=${skipAlbumsOver}` : undefined);
      } catch (error) { rethrowIfLineSafetyStop(error); setCoverage(db, accountId, `albums:${chat.mid}`, "partial", String(error).slice(0, 240)); }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    let saved = 0;
    let retried = 0;
    for (const [index, chat] of chats.entries()) {
      onProgress(`進行中: メッセージ ${index + 1}/${chats.length}`);
      let chatSaved = 0;
      let complete = false;
      try {
        const fetcher = await chat.messageFetcher();
        for (let page = 0; page < pagesPerChat; page++) {
          const batch = await fetcher.fetch(100);
          onProgress(`取得: トーク ${index + 1}/${chats.length} ページ ${page + 1} (${batch.length}件)`);
          if (!batch.length) { complete = true; break; }
          const fresh = batch.filter((item) => !hasMessage(db, accountId, chat.mid, item.raw.id));
          const retry = batch.filter((item) => messageNeedsDecryptRetry(db, accountId, chat.mid, item.raw.id));
          const delta = [...fresh, ...retry.filter((item) => !fresh.some((newItem) => newItem.raw.id === item.raw.id))];
          if (!delta.length && pagesPerChat !== Infinity) { complete = true; break; }
          mergeMessages(db, delta.map((item) => {
            const decryptError = (item as unknown as { _decryptionError?: string })._decryptionError;
            return {
              accountId, chatMid: chat.mid, messageId: item.raw.id,
              sentAt: Number(item.raw.createdTime ?? item.raw.deliveredTime ?? 0),
              text: decryptError ? "" : item.text ?? "", metadata: item.raw.contentMetadata,
              raw: decryptError ? { ...item.raw, _archiveDecryptionError: decryptError } : item.raw,
            };
          }), String(batch[0]?.raw.id ?? ""));
          let mediaIndex = 0;
          for (const item of batch) {
            if (messageMediaType(item.raw.contentType)) {
              if (hasMedia(db, accountId, chat.mid, item.raw.id)) continue;
              if (mediaWasUnsent(item.raw)) {
                setCoverage(db, accountId, `message-media:${chat.mid}:${item.raw.id}`, "unavailable", "LINE history marks this message UNSENT; media bytes are no longer served");
                onProgress(`メディア取得不能: 送信取消済みメッセージ (${chat.mid}/${item.raw.id})`);
                continue;
              }
              mediaIndex++;
              if (mediaIndex % 10 === 1 || mediaIndex === delta.length) onProgress(`取得中: トーク ${index + 1}/${chats.length} メッセージメディア ${mediaIndex}件目`);
              try {
                const blob = await item.getData();
                await saveMedia(db, accountId, chat.mid, item.raw.id, String(item.raw.contentType), new Uint8Array(await blob.arrayBuffer()), mediaRoot);
                await new Promise((resolve) => setTimeout(resolve, 400));
              } catch (error) {
                setCoverage(db, accountId, `message-media:${chat.mid}:${item.raw.id}`, "retryable", String(error).slice(0, 240));
                onProgress(`メディア保留: トーク ${index + 1}/${chats.length} (${String(error).slice(0, 100)})`);
                rethrowIfLineSafetyStop(error);
              }
            }
          }
          saved += fresh.length;
          retried += retry.length;
          chatSaved += fresh.length;
          if (delta.length < batch.length && pagesPerChat !== Infinity) { complete = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
        const undecryptedRow = db.query("SELECT COUNT(*) AS n FROM messages WHERE account_id=? AND chat_mid=? AND instr(COALESCE(raw_json,''),?)>0")
          .get(accountId, chat.mid, '"_archiveDecryptionError"') as { n: number };
        const undecrypted = undecryptedRow.n;
        const detail = `new=${chatSaved}; undecrypted=${undecrypted}; pageLimit=${pagesPerChat === Infinity ? "all" : pagesPerChat}`;
        setCoverage(db, accountId, `chat:${chat.mid}`, undecrypted ? "partial" : complete ? "complete" : "partial", detail);
      } catch (error) {
        setCoverage(db, accountId, `chat:${chat.mid}`, "retryable", String(error).slice(0, 240));
        onProgress(`メッセージ保留: トーク ${index + 1}/${chats.length} (${String(error).slice(0, 120)})`);
        rethrowIfLineSafetyStop(error);
      }
    }
    onProgress(`バックアップ完了: 新規メッセージ${saved}件 / 復号再試行${retried}件`);
    return { contacts: users.length, conversations: chats.length, messagesAdded: saved };
  } finally {
    db.close();
  }
}
