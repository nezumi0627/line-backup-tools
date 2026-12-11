import { existsSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";

type Row = Record<string, unknown>;

function parseJson(value: unknown): Row {
  if (value && typeof value === "object") return value as Row;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as Row : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function richText(value: unknown): string {
  if (typeof value === "string") return value;
  const rich = parseJson(value);
  return text(rich.content) || text(rich.text);
}

function imagePath(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0 && value.length < 2048) return value;
    if (value && typeof value === "object") {
      const row = value as Row;
      const path = text(row.url) || text(row.path) || text(row.picturePath) || text(row.thumbnailUrl);
      if (path && path.length < 2048) return path;
    }
  }
  return "";
}

function profileImageSource(path: string): URL | null {
  try {
    const url = path.startsWith("http://") || path.startsWith("https://")
      ? new URL(path)
      : new URL(`/` + path.replace(/^\/+/, ""), "https://profile.line-scdn.net");
    return url.protocol === "https:" && ["profile.line-scdn.net", "obs.line-scdn.net", "obs.line-apps.com"].includes(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

function contactView(mid: string, raw: Row) {
  const profile = parseJson(raw.targetProfileDetail);
  const friend = parseJson(raw.friendDetail);
  const friendUser = parseJson(friend.user);
  return {
    mid,
    name: text(friendUser.overriddenName) || text(friendUser.displayName) || text(profile.profileName) || text(raw.displayName) || mid,
    status: richText(profile.statusMessage) || richText(friendUser.statusMessage) || richText(raw.statusMessage),
    avatarPath: imagePath(profile.picturePath, profile.thumbnailUrl, friendUser.picturePath, friendUser.thumbnailUrl, raw.picturePath),
    coverPath: imagePath(profile.coverPath, profile.coverImage, profile.backgroundPath, friendUser.coverPath, raw.coverPath, raw.coverImage),
    raw,
  };
}

function validMid(value: string | null): value is string {
  return Boolean(value && /^[A-Za-z0-9_-]{1,80}$/.test(value));
}

function responseJson(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

function imageType(bytes: Uint8Array, storedType: string): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "GIF8") return "image/gif";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  if (String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") return "video/mp4";
  if (String.fromCharCode(...bytes.subarray(0, 4)) === "%PDF") return "application/pdf";
  if (storedType.includes("/")) return storedType;
  return "application/octet-stream";
}

export function startArchiveGui(accountId: string) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(accountId)) throw new Error("Invalid account ID");
  const root = process.env.LINE_BACKUP_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? ".", "line-backup-tools");
  const archivePath = join(root, "archives", `${accountId}.sqlite`);
  if (!existsSync(archivePath)) throw new Error(`Backup archive not found: ${archivePath}`);
  const mediaRoot = `${archivePath}.media`;
  const db = new Database(archivePath, { readonly: true, create: false });
  const hasProfileImages = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_images'").get());
  const withSavedProfileImages = (mid: string, raw: Row) => {
    const contact = contactView(mid, raw);
    if (hasProfileImages) {
      if (!contact.avatarPath && db.query("SELECT 1 FROM profile_images WHERE account_id=? AND mid=? AND kind='avatar' LIMIT 1").get(accountId, mid)) contact.avatarPath = "saved";
      if (!contact.coverPath && db.query("SELECT 1 FROM profile_images WHERE account_id=? AND mid=? AND kind='cover' LIMIT 1").get(accountId, mid)) contact.coverPath = "saved";
    }
    return contact;
  };
  const port = Number(process.env.LINE_BACKUP_GUI_PORT ?? 4175);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    db.close();
    throw new Error("LINE_BACKUP_GUI_PORT must be between 1024 and 65535");
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      if (request.headers.get("host") !== `127.0.0.1:${port}`) {
        return new Response("Not found", { status: 404 });
      }
      const origin = request.headers.get("origin");
      if (origin) {
        try {
          if (new URL(origin).host !== `127.0.0.1:${port}`) return new Response("Forbidden", { status: 403 });
        } catch {
          return new Response("Forbidden", { status: 403 });
        }
      }

      if (url.pathname === "/") {
        const html = await Bun.file(join(import.meta.dir, "gui.html")).text();
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          },
        });
      }
      if (url.pathname === "/gui.js") {
        return new Response(Bun.file(join(import.meta.dir, "gui-client.js")), {
          headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        });
      }
      if (url.pathname === "/api/profile") {
        const row = db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null;
        const raw = parseJson(row?.raw_json);
        return responseJson({
          mid: text(raw.mid),
          name: text(raw.displayName) || accountId,
          status: richText(raw.statusMessage),
          avatarPath: imagePath(raw.picturePath, raw.thumbnailUrl) || (hasProfileImages && db.query("SELECT 1 FROM profile_images WHERE account_id=? AND mid=? AND kind='avatar' LIMIT 1").get(accountId, text(raw.mid)) ? "saved" : ""),
          coverPath: imagePath(raw.coverPath, raw.coverImage, raw.backgroundPath, raw.coverImageUrl) || (hasProfileImages && db.query("SELECT 1 FROM profile_images WHERE account_id=? AND mid=? AND kind='cover' LIMIT 1").get(accountId, text(raw.mid)) ? "saved" : ""),
          raw,
        });
      }
      if (url.pathname === "/api/summary") {
        const count = (table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id=?`).get(accountId) as { n: number }).n;
        const undecrypted = (db.query("SELECT COUNT(*) AS n FROM messages WHERE account_id=? AND instr(COALESCE(raw_json,''),?)>0").get(accountId, '"_archiveDecryptionError"') as { n: number }).n;
        const profile = parseJson((db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null)?.raw_json);
        return responseJson({ accountId, mid: text(profile.mid), displayName: text(profile.displayName) || accountId, contacts: count("contacts"), chats: count("conversations"), messages: count("messages"), media: count("media"), undecrypted });
      }
      if (url.pathname === "/api/chats") {
        const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120).toLocaleLowerCase();
        const rows = db.query(`SELECT c.mid,c.raw_json,
          (SELECT m.text FROM messages m WHERE m.account_id=c.account_id AND m.chat_mid=c.mid ORDER BY m.sent_at DESC,m.message_id DESC LIMIT 1) AS preview,
          (SELECT m.sent_at FROM messages m WHERE m.account_id=c.account_id AND m.chat_mid=c.mid ORDER BY m.sent_at DESC,m.message_id DESC LIMIT 1) AS last_at,
          (SELECT COUNT(*) FROM messages m WHERE m.account_id=c.account_id AND m.chat_mid=c.mid) AS message_count
          FROM conversations c WHERE c.account_id=?`).all(accountId) as Array<{ mid: string; raw_json: string; preview: string | null; last_at: number | null; message_count: number }>;
        const matchingChatMids = q
          ? new Set((db.query("SELECT DISTINCT chat_mid FROM messages WHERE account_id=? AND text LIKE ?").all(accountId, `%${q}%`) as Array<{ chat_mid: string }>).map((row) => row.chat_mid))
          : new Set<string>();
        const contacts = new Map((db.query("SELECT mid,raw_json FROM contacts WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>)
          .map((row) => [row.mid, withSavedProfileImages(row.mid, parseJson(row.raw_json))]));
        const participants = new Map((db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=?").all(accountId, "participant-profiles") as Array<{ record_id: string; raw_json: string }>)
          .map((row) => [row.record_id, withSavedProfileImages(row.record_id, parseJson(row.raw_json))]));
        const chats = rows.map((row) => {
          const raw = parseJson(row.raw_json);
          const peer = raw.type === "PEER" || raw.type === 2;
          const contact = peer ? contacts.get(row.mid) ?? participants.get(row.mid) : undefined;
          return { mid: row.mid, name: text(raw.chatName) || contact?.name || row.mid, type: text(raw.type), avatarPath: imagePath(raw.picturePath, raw.thumbnailUrl) || contact?.avatarPath || "", preview: row.preview ?? "", lastAt: row.last_at ?? 0, messageCount: row.message_count };
        }).filter((chat) => !q || `${chat.name} ${chat.mid} ${chat.preview}`.toLocaleLowerCase().includes(q) || matchingChatMids.has(chat.mid))
          .sort((a, b) => b.lastAt - a.lastAt);
        return responseJson(chats);
      }
      if (url.pathname === "/api/contacts") {
        const q = (url.searchParams.get("q") ?? "").trim().slice(0, 120).toLocaleLowerCase();
        const rows = db.query("SELECT mid,raw_json FROM contacts WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>;
        const conversationMids = new Set((db.query("SELECT mid FROM conversations WHERE account_id=?").all(accountId) as Array<{ mid: string }>).map((row) => row.mid));
        const contacts = rows.map((row) => {
          const contact = withSavedProfileImages(row.mid, parseJson(row.raw_json));
          return { ...contact, hasConversation: conversationMids.has(row.mid) };
        }).filter((contact) => !q || `${contact.name} ${contact.status} ${contact.mid}`.toLocaleLowerCase().includes(q))
          .sort((a, b) => a.name.localeCompare(b.name, "ja"));
        return responseJson(contacts);
      }
      if (url.pathname === "/api/messages") {
        const chatMid = url.searchParams.get("chat");
        if (!validMid(chatMid)) return responseJson({ error: "Invalid chat" }, 400);
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 60) || 60));
        const beforeAt = Number(url.searchParams.get("beforeAt"));
        const beforeId = url.searchParams.get("beforeId") ?? "";
        const hasBefore = Number.isFinite(beforeAt) && beforeId.length > 0;
        const rows = hasBefore
          ? db.query(`SELECT m.message_id,m.sent_at,m.text,m.metadata_json,m.raw_json,med.sha256,med.content_type,cov.status AS media_status,cov.detail AS media_detail,em.sha256 AS encrypted_sha
              FROM messages m LEFT JOIN media med ON med.account_id=m.account_id AND med.chat_mid=m.chat_mid AND med.message_id=m.message_id
              LEFT JOIN coverage cov ON cov.account_id=m.account_id AND cov.scope=('message-media:'||m.chat_mid||':'||m.message_id)
              LEFT JOIN encrypted_media em ON em.account_id=m.account_id AND em.chat_mid=m.chat_mid AND em.message_id=m.message_id AND em.sha256=(SELECT e2.sha256 FROM encrypted_media e2 WHERE e2.account_id=m.account_id AND e2.chat_mid=m.chat_mid AND e2.message_id=m.message_id ORDER BY e2.observed_at DESC LIMIT 1)
              WHERE m.account_id=? AND m.chat_mid=? AND (m.sent_at<? OR (m.sent_at=? AND m.message_id<?))
              ORDER BY m.sent_at DESC,m.message_id DESC LIMIT ?`).all(accountId, chatMid, beforeAt, beforeAt, beforeId, limit)
          : db.query(`SELECT m.message_id,m.sent_at,m.text,m.metadata_json,m.raw_json,med.sha256,med.content_type,cov.status AS media_status,cov.detail AS media_detail,em.sha256 AS encrypted_sha
              FROM messages m LEFT JOIN media med ON med.account_id=m.account_id AND med.chat_mid=m.chat_mid AND med.message_id=m.message_id
              LEFT JOIN coverage cov ON cov.account_id=m.account_id AND cov.scope=('message-media:'||m.chat_mid||':'||m.message_id)
              LEFT JOIN encrypted_media em ON em.account_id=m.account_id AND em.chat_mid=m.chat_mid AND em.message_id=m.message_id AND em.sha256=(SELECT e2.sha256 FROM encrypted_media e2 WHERE e2.account_id=m.account_id AND e2.chat_mid=m.chat_mid AND e2.message_id=m.message_id ORDER BY e2.observed_at DESC LIMIT 1)
              WHERE m.account_id=? AND m.chat_mid=?
              ORDER BY m.sent_at DESC,m.message_id DESC LIMIT ?`).all(accountId, chatMid, limit);
        const contactRows = db.query("SELECT mid,raw_json FROM contacts WHERE account_id=?").all(accountId) as Array<{ mid: string; raw_json: string }>;
        const contactMap = new Map(contactRows.map((row) => [row.mid, withSavedProfileImages(row.mid, parseJson(row.raw_json))]));
        const participantRows = db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=?").all(accountId, "participant-profiles") as Array<{ record_id: string; raw_json: string }>;
        for (const row of participantRows) contactMap.set(row.record_id, withSavedProfileImages(row.record_id, parseJson(row.raw_json)));
        const openChatMembers = parseJson((db.query("SELECT raw_json FROM extras WHERE account_id=? AND scope=? AND record_id='snapshot'").get(accountId, `openchat:members:${chatMid}`) as { raw_json?: string } | null)?.raw_json);
        if (Array.isArray(openChatMembers)) {
          for (const member of openChatMembers) {
            const item = parseJson(member);
            const memberMid = text(item.squareMemberMid);
            if (memberMid) contactMap.set(memberMid, { ...withSavedProfileImages(memberMid, item), name: text(item.displayName) || memberMid });
          }
        }
        const ownProfile = parseJson((db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null)?.raw_json);
        const ownMid = text(ownProfile.mid);
        const ownView = { name: text(ownProfile.displayName) || "自分", avatarPath: imagePath(ownProfile.picturePath, ownProfile.thumbnailUrl) || (hasProfileImages && db.query("SELECT 1 FROM profile_images WHERE account_id=? AND mid=? AND kind='avatar' LIMIT 1").get(accountId, ownMid) ? "saved" : "") };
        const messages = (rows as Array<{ message_id: string; sent_at: number; text: string; metadata_json: string | null; raw_json: string | null; sha256: string | null; content_type: string | null; media_status: string | null; media_detail: string | null; encrypted_sha: string | null }>).map((row) => {
          const raw = parseJson(row.raw_json);
          const from = text(raw.from);
          const sender = from === ownMid ? ownView : contactMap.get(from);
          return {
            id: row.message_id,
            sentAt: row.sent_at,
            text: row.text,
            from,
            fromName: sender?.name ?? "不明なユーザー",
            fromAvatarPath: sender?.avatarPath ?? "",
            isSelf: Boolean(parseJson(raw._openchat).isSelf),
            to: text(raw.to),
            contentType: text(raw.contentType),
            metadata: parseJson(row.metadata_json),
            undecrypted: Boolean(raw._archiveDecryptionError),
            media: row.sha256 ? { hash: row.sha256, contentType: row.content_type ?? "" } : null,
            encryptedMedia: row.encrypted_sha ? { hash: row.encrypted_sha } : null,
            mediaStatus: row.media_status,
            mediaDetail: row.media_detail,
          };
        }).reverse();
        const oldest = messages[0];
        return responseJson({ messages, hasOlder: messages.length === limit, next: oldest ? { beforeAt: oldest.sentAt, beforeId: oldest.id } : null });
      }
      if (url.pathname === "/api/media-list") {
        const chatMid = url.searchParams.get("chat");
        if (!validMid(chatMid)) return responseJson({ error: "Invalid chat" }, 400);
        const rows = db.query("SELECT message_id,sha256,content_type FROM media WHERE account_id=? AND chat_mid=? AND message_id NOT LIKE 'album-%' ORDER BY message_id").all(accountId, chatMid) as Array<{ message_id: string; sha256: string; content_type: string }>;
        return responseJson(rows.map((row) => ({ id: row.message_id, hash: row.sha256, contentType: row.content_type })));
      }
      if (url.pathname === "/api/albums") {
        const chatMid = url.searchParams.get("chat");
        if (!validMid(chatMid)) return responseJson({ error: "Invalid chat" }, 400);
        const rows = db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=? ORDER BY record_id").all(accountId, `album:${chatMid}`) as Array<{ record_id: string; raw_json: string }>;
        const albums = rows.map((row) => {
          const raw = parseJson(row.raw_json);
          const albumId = text(raw.albumId) || row.record_id;
          const photos = db.query("SELECT record_id,raw_json FROM extras WHERE account_id=? AND scope=? ORDER BY record_id").all(accountId, `album:${chatMid}:${albumId}`) as Array<{ record_id: string; raw_json: string }>;
          let coverHash = "";
          let savedCount = 0;
          for (const photo of photos) {
            const detail = parseJson(photo.raw_json);
            const photoId = text(detail.photoId) || text(detail.id) || text(detail.oid) || photo.record_id;
            const asset = db.query("SELECT sha256 FROM media WHERE account_id=? AND chat_mid=? AND message_id=?").get(accountId, chatMid, `album-${albumId}-${photoId}`) as { sha256: string } | null;
            if (asset) { savedCount++; if (!coverHash) coverHash = asset.sha256; }
          }
          return { albumId, title: text(raw.title) || `アルバム ${albumId}`, createTime: Number(raw.createTime ?? 0), updateTime: Number(raw.updateTime ?? 0), photoCount: Number(raw.photoCount ?? photos.length), imageCount: Number(raw.imageCount ?? 0), videoCount: Number(raw.videoCount ?? 0), savedCount, coverHash };
        }).sort((a, b) => b.updateTime - a.updateTime);
        return responseJson(albums);
      }
      if (url.pathname === "/api/album-media") {
        const chatMid = url.searchParams.get("chat");
        const albumId = url.searchParams.get("album") ?? "";
        if (!validMid(chatMid) || !/^\d{1,32}$/.test(albumId)) return responseJson({ error: "Invalid album" }, 400);
        const limit = Math.min(80, Math.max(1, Number(url.searchParams.get("limit") ?? 60) || 60));
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        const rows = db.query("SELECT message_id,sha256,content_type FROM media WHERE account_id=? AND chat_mid=? AND message_id LIKE ? ORDER BY message_id LIMIT ? OFFSET ?").all(accountId, chatMid, `album-${albumId}-%`, limit, offset) as Array<{ message_id: string; sha256: string; content_type: string }>;
        const items = rows.map((row) => {
          const photoId = row.message_id.slice(`album-${albumId}-`.length);
          const extra = db.query("SELECT raw_json FROM extras WHERE account_id=? AND scope=? AND record_id=?").get(accountId, `album:${chatMid}:${albumId}`, photoId) as { raw_json?: string } | null;
          const raw = parseJson(extra?.raw_json);
          return { id: row.message_id, photoId, hash: row.sha256, contentType: row.content_type, createTime: Number(raw.createTime ?? 0), createUserMid: text(raw.createUserMid), raw };
        });
        const total = (db.query("SELECT COUNT(*) AS n FROM media WHERE account_id=? AND chat_mid=? AND message_id LIKE ?").get(accountId, chatMid, `album-${albumId}-%`) as { n: number }).n;
        return responseJson({ items, total, nextOffset: offset + rows.length < total ? offset + rows.length : null });
      }
      const profileImageMatch = url.pathname.match(/^\/api\/profile-image\/([A-Za-z0-9_-]{1,80})$/);
      if (profileImageMatch) {
        const mid = profileImageMatch[1]!;
        const kind = url.searchParams.get("kind") === "cover" ? "cover" : "avatar";
        const requestedVersion = url.searchParams.get("version");
        if (hasProfileImages && (!requestedVersion || /^[a-f0-9]{64}$/i.test(requestedVersion))) {
          const saved = requestedVersion
            ? db.query("SELECT sha256,content_type FROM profile_images WHERE account_id=? AND mid=? AND kind=? AND sha256=?").get(accountId, mid, kind, requestedVersion.toLowerCase()) as { sha256: string; content_type: string } | null
            : db.query("SELECT sha256,content_type FROM profile_images WHERE account_id=? AND mid=? AND kind=? ORDER BY observed_at DESC LIMIT 1").get(accountId, mid, kind) as { sha256: string; content_type: string } | null;
          if (saved) {
            const path = join(mediaRoot, accountId, "profiles", saved.sha256.slice(0, 2), saved.sha256);
            const file = Bun.file(path);
            if (await file.exists()) return new Response(file, { headers: { "Content-Type": saved.content_type, "Cache-Control": "private, max-age=21600", "X-Content-Type-Options": "nosniff" } });
          }
        }
        let raw: Row = {};
        if (mid === text((db.query("SELECT json_extract(raw_json,'$.mid') AS mid FROM account_profile WHERE account_id=?").get(accountId) as { mid?: string } | null)?.mid)) {
          raw = parseJson((db.query("SELECT raw_json FROM account_profile WHERE account_id=?").get(accountId) as { raw_json?: string } | null)?.raw_json);
        } else {
          raw = parseJson((db.query("SELECT raw_json FROM contacts WHERE account_id=? AND mid=?").get(accountId, mid) as { raw_json?: string } | null)?.raw_json);
        }
        const profile = parseJson(raw.targetProfileDetail);
        const friendUser = parseJson(parseJson(raw.friendDetail).user);
        const path = kind === "cover"
          ? imagePath(profile.coverPath, profile.coverImage, profile.backgroundPath, friendUser.coverPath, friendUser.coverImage, raw.coverPath, raw.coverImage, raw.backgroundPath, raw.coverImageUrl)
          : imagePath(raw.picturePath, raw.thumbnailUrl, profile.picturePath, profile.thumbnailUrl, friendUser.picturePath, friendUser.thumbnailUrl);
        const source = path ? profileImageSource(path) : null;
        if (!source) return new Response("Not found", { status: 404 });
        try {
          const upstream = await fetch(source, { signal: AbortSignal.timeout(10_000) });
          const contentType = upstream.headers.get("content-type")?.split(";")[0] ?? "";
          if (!upstream.ok || !/^image\/(jpeg|png|gif|webp|avif)$/i.test(contentType)) return new Response("Image unavailable", { status: 404 });
          const bytes = await upstream.arrayBuffer();
          if (bytes.byteLength > 8 * 1024 * 1024) return new Response("Image too large", { status: 413 });
          return new Response(bytes, {
            headers: { "Content-Type": contentType, "Cache-Control": "private, max-age=21600", "X-Content-Type-Options": "nosniff" },
          });
        } catch {
          return new Response("Image unavailable", { status: 404 });
        }
      }
      const profileHistoryMatch = url.pathname.match(/^\/api\/profile-image-history\/([A-Za-z0-9_-]{1,80})$/);
      if (profileHistoryMatch) {
        const mid = profileHistoryMatch[1]!;
        if (!hasProfileImages) return responseJson([]);
        const rows = db.query("SELECT kind,sha256,content_type,observed_at FROM profile_images WHERE account_id=? AND mid=? ORDER BY observed_at DESC")
          .all(accountId, mid) as Array<{ kind: string; sha256: string; content_type: string; observed_at: number }>;
        return responseJson(rows.map((row) => ({ ...row, url: `/api/profile-image/${encodeURIComponent(mid)}?kind=${row.kind}&version=${row.sha256}` })));
      }
      const mediaMatch = url.pathname.match(/^\/api\/media\/([a-f0-9]{64})$/i);
      if (mediaMatch) {
        const hash = mediaMatch[1]!.toLowerCase();
        const known = db.query("SELECT content_type FROM media WHERE account_id=? AND sha256=? LIMIT 1").get(accountId, hash) as { content_type: string } | null;
        if (!known) return new Response("Not found", { status: 404 });
        const mediaPath = join(mediaRoot, accountId, hash.slice(0, 2), hash);
        const file = Bun.file(mediaPath);
        if (!(await file.exists())) return new Response("Not found", { status: 404 });
        const prefix = new Uint8Array(await file.slice(0, 16).arrayBuffer());
        return new Response(file, {
          headers: {
            "Content-Type": imageType(prefix, known.content_type),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      const encryptedMediaMatch = url.pathname.match(/^\/api\/encrypted-media\/([a-f0-9]{64})$/i);
      if (encryptedMediaMatch) {
        const hash = encryptedMediaMatch[1]!.toLowerCase();
        const known = db.query("SELECT content_type,path FROM encrypted_media WHERE account_id=? AND sha256=? LIMIT 1").get(accountId, hash) as { content_type: string; path: string } | null;
        if (!known) return new Response("Not found", { status: 404 });
        const file = Bun.file(known.path);
        if (!(await file.exists())) return new Response("Not found", { status: 404 });
        return new Response(file, { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="encrypted-${hash.slice(0, 12)}.bin"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/`,
    stop: () => {
      server.stop(true);
      db.close();
    },
  };
}
