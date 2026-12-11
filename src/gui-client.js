const $ = (id) => document.getElementById(id);
const workspace = $("workspace"), list = $("list"), main = $("main"), search = $("search");
let mode = "chats", selectedMid = "", profileMid = "", searchTimer;

const request = async (path) => {
  const response = await fetch(path, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`読み込み失敗 (${response.status})`);
  return response.json();
};
const element = (tag, className, value) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
};
const button = (className, label, action) => {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
};
const time = (value) => value ? new Date(Number(value)).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" }) : "";
const shortMid = (value) => value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-5)}` : value;
const mediaKind = (type) => {
  const value = String(type ?? "").toUpperCase();
  if (["IMAGE", "PHOTO", "2"].includes(value)) return "image";
  if (["VIDEO", "3"].includes(value)) return "video";
  if (["AUDIO", "4"].includes(value)) return "audio";
  return "file";
};
function imageUrl(path, mid, kind = "avatar") {
  return path && mid ? `/api/profile-image/${encodeURIComponent(mid)}?kind=${kind}` : "";
}
function avatar(name, path, mid, size = "") {
  const fallback = element("span", `avatar-fallback ${size}`, (name || "?").trim().slice(0, 1));
  const url = imageUrl(path, mid);
  if (!url) return fallback;
  const wrapper = element("span", `avatar ${size}`);
  const image = element("img");
  image.src = url;
  image.alt = "";
  image.loading = "lazy";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => wrapper.replaceWith(fallback), { once: true });
  wrapper.append(image);
  return wrapper;
}
function metadataDetails(value) {
  const details = element("details", "details");
  const summary = element("summary", "", "プロフィール・メタデータ");
  const pre = element("pre");
  pre.textContent = JSON.stringify(value ?? {}, null, 2);
  details.append(summary, pre);
  return details;
}
function setMode(next) {
  mode = next;
  $("chats-tab").setAttribute("aria-selected", String(mode === "chats"));
  $("contacts-tab").setAttribute("aria-selected", String(mode === "contacts"));
  search.placeholder = mode === "chats" ? "トーク名・MID・本文を検索" : "友だち名・MID・ステメを検索";
  loadList();
}
async function loadSummary() {
  const summary = await request("/api/summary");
  profileMid = summary.mid || "";
  $("account-label").textContent = `${summary.displayName} · ${summary.accountId}`;
  const stats = $("stats");
  stats.replaceChildren();
  for (const [label, value] of [["友だち", summary.contacts], ["トーク", summary.chats], ["メッセージ", summary.messages], ["メディア", summary.media], ["未復号", summary.undecrypted]]) {
    const item = element("span");
    item.append(element("b", "", value), document.createTextNode(` ${label}`));
    stats.append(item);
  }
}
async function loadList() {
  list.replaceChildren();
  try {
    const rows = await request(`/api/${mode}?q=${encodeURIComponent(search.value.trim())}`);
    if (!rows.length) {
      list.append(element("p", "empty", mode === "chats" ? "トークが見つかりません" : "友だちが見つかりません"));
      return;
    }
    for (const row of rows) {
      const item = button("list-row", "", () => mode === "chats" ? openChat(row) : openContact(row));
      item.setAttribute("aria-current", String(row.mid === selectedMid));
      item.append(avatar(row.name, row.avatarPath, row.mid));
      const body = element("span", "list-body");
      const title = element("span", "list-name");
      title.append(element("span", "", row.name), element("span", "list-meta", mode === "chats" ? time(row.lastAt) : ""));
      body.append(title, element("span", "list-preview", mode === "chats" ? (row.preview || `${row.messageCount}件`) : (row.status || "ステータスメッセージなし")));
      item.append(body);
      list.append(item);
    }
  } catch (error) {
    list.append(element("p", "error", error.message));
  }
}
function renderHeader(title, mid, backAction) {
  const header = element("div", "thread-head");
  const left = element("div", "thread-header-main");
  left.append(button("back", "一覧へ戻る", backAction));
  const block = element("div", "thread-title");
  block.append(element("h2", "", title), element("p", "", mid));
  left.append(block);
  header.append(left);
  return header;
}
function selectThreadTab(selected) {
  const tabs = main.querySelector(".thread-tabs");
  for (const tab of tabs?.querySelectorAll("button") ?? []) tab.setAttribute("aria-selected", String(tab.dataset.view === selected));
}
async function openChat(chat) {
  selectedMid = chat.mid;
  workspace.classList.add("has-selection");
  main.replaceChildren(renderHeader(chat.name, chat.mid, () => workspace.classList.remove("has-selection")));
  const tabs = element("div", "thread-tabs");
  for (const [label, view, action] of [
    ["メッセージ", "messages", () => loadMessages(chat.mid)],
    ["トーク添付", "attachments", () => loadAttachments(chat.mid)],
    ["アルバム", "albums", () => loadAlbums(chat.mid)],
  ]) {
    const tab = button("tab", label, action);
    tab.dataset.view = view;
    tab.setAttribute("aria-selected", String(view === "messages"));
    tabs.append(tab);
  }
  main.append(tabs);
  await loadMessages(chat.mid);
}
function renderMessage(message) {
  const own = message.isSelf || message.from === profileMid;
  const mediaMessage = ["image", "video", "audio", "file"].includes(mediaKind(message.contentType));
  const item = element("article", `message${own ? " self" : ""}`);
  const info = element("div", "message-info");
  const senderName = own ? "自分" : message.fromName || "不明なユーザー";
  info.append(avatar(senderName, message.fromAvatarPath, message.from, "avatar-small"), element("span", "sender-name", senderName), element("time", "", time(message.sentAt)), element("span", "", message.contentType));
  item.append(info);
  if (message.undecrypted) item.append(element("div", "bubble", "暗号化済み・未復号（元データは保存済み）"));
  else if (message.text) item.append(element("div", "bubble", message.text));
  if (message.media) {
    const url = `/api/media/${message.media.hash}`;
    const kind = mediaKind(message.contentType);
    if (kind !== "file") {
      const media = element(kind === "video" ? "video" : kind === "audio" ? "audio" : "img", "attachment");
      media.src = url;
      if (["video", "audio"].includes(kind)) media.controls = true;
      media.loading = "lazy";
      item.append(media);
    } else {
      const link = element("a", "details", "添付ファイルを開く");
      link.href = url;
      link.target = "_blank";
      link.rel = "noreferrer";
      item.append(link);
    }
  } else if (mediaMessage && String(message.metadata?.UNSENT ?? "").toLowerCase() === "true") {
    item.append(element("p", "list-meta", "LINE側で送信取消済みのため、添付データは取得できません"));
  } else if (mediaMessage && message.encryptedMedia) {
    item.append(element("p", "list-meta", "E2EE認証に失敗したため、暗号化データを保存しました（このままでは再生できません）"));
    const link = element("a", "details", "暗号化データをダウンロード");
    link.href = `/api/encrypted-media/${message.encryptedMedia.hash}`;
    link.download = `encrypted-${message.id}.bin`;
    item.append(link);
  } else if (mediaMessage && message.mediaStatus === "retryable") {
    const label = String(message.mediaDetail ?? "").includes("E2EE media authentication failed")
      ? "LINEから取得した動画のE2EE認証に失敗しました。表示可能なデータは未保存です"
      : `添付データ未保存: ${message.mediaDetail || "取得失敗"}`;
    item.append(element("p", "list-meta", label));
  }
  item.append(metadataDetails({ messageId: message.id, from: message.from, to: message.to, contentType: message.contentType, metadata: message.metadata, undecrypted: message.undecrypted }));
  return item;
}
async function loadMessages(mid, before = null, append = false) {
  const container = append ? main.querySelector(".messages") : element("div", "messages scroll-panel");
  if (!container) return;
  if (!append) container.replaceChildren();
  try {
    const query = new URLSearchParams({ chat: mid, limit: "60" });
    if (before) { query.set("beforeAt", before.beforeAt); query.set("beforeId", before.beforeId); }
    const data = await request(`/api/messages?${query}`);
    let older = container.querySelector(".older-wrap");
    if (data.hasOlder) {
      if (!older) { older = element("div", "older-wrap"); container.prepend(older); }
      older.replaceChildren(button("quiet-button", "古いメッセージを読み込む", async (event) => {
        event.currentTarget.disabled = true;
        await loadMessages(mid, data.next, true);
      }));
    } else older?.remove();
    const fragment = document.createDocumentFragment();
    for (const message of data.messages) fragment.append(renderMessage(message));
    if (append) {
      const first = container.querySelector(".message");
      const oldHeight = container.scrollHeight, oldTop = container.scrollTop;
      container.insertBefore(fragment, first);
      container.scrollTop = oldTop + container.scrollHeight - oldHeight;
    } else {
      container.append(fragment);
      if (!data.messages.length) container.append(element("p", "empty", "このトークに保存メッセージはありません"));
      main.append(container);
      container.scrollTop = container.scrollHeight;
    }
  } catch (error) {
    container.append(element("p", "error", error.message));
    if (!append) main.append(container);
  }
}
function galleryItem(file) {
  const item = element("article", "gallery-item");
  const kind = mediaKind(file.contentType), url = `/api/media/${file.hash}`;
  if (kind === "image" || kind === "video") {
    const preview = element(kind === "video" ? "video" : "img");
    preview.src = url;
    preview.alt = "保存メディア";
    preview.loading = "lazy";
    if (kind === "video") preview.controls = true;
    item.append(preview);
  } else {
    const link = element("a", "details", "ファイルを開く");
    link.href = url;
    link.target = "_blank";
    link.rel = "noreferrer";
    item.append(link);
  }
  item.append(element("p", "", file.id));
  return item;
}
async function loadAttachments(mid) {
  selectThreadTab("attachments");
  main.querySelector(".thread-content")?.remove();
  const panel = element("div", "thread-content scroll-panel");
  const gallery = element("div", "gallery");
  panel.append(gallery);
  try {
    const files = await request(`/api/media-list?chat=${encodeURIComponent(mid)}`);
    if (!files.length) gallery.append(element("p", "empty", "トーク添付メディアはありません"));
    else for (const file of files) gallery.append(galleryItem(file));
  } catch (error) { panel.append(element("p", "error", error.message)); }
  main.append(panel);
}
function albumCard(album, chatMid) {
  const card = button("album-card", "", () => openAlbum(chatMid, album));
  if (album.coverHash) {
    const cover = element("img", "album-cover");
    cover.src = `/api/media/${album.coverHash}`;
    cover.alt = "";
    cover.loading = "lazy";
    card.append(cover);
  } else card.append(element("span", "album-cover album-cover-empty", "画像なし"));
  const text = element("span", "album-card-text");
  text.append(element("strong", "", album.title), element("span", "list-meta", `${album.savedCount} / ${album.photoCount} 件保存 · ${time(album.updateTime)}`));
  card.append(text);
  return card;
}
async function loadAlbums(chatMid) {
  selectThreadTab("albums");
  main.querySelector(".thread-content")?.remove();
  const panel = element("div", "thread-content scroll-panel");
  try {
    const albums = await request(`/api/albums?chat=${encodeURIComponent(chatMid)}`);
    if (!albums.length) panel.append(element("p", "empty", "このトークにアルバムはありません"));
    else {
      const grid = element("div", "album-list");
      for (const album of albums) grid.append(albumCard(album, chatMid));
      panel.append(grid);
    }
  } catch (error) { panel.append(element("p", "error", error.message)); }
  main.append(panel);
}
async function openAlbum(chatMid, album) {
  selectThreadTab("albums");
  main.querySelector(".thread-content")?.remove();
  const panel = element("div", "thread-content album-view");
  const header = element("div", "album-view-head");
  header.append(button("quiet-button", "アルバム一覧", () => loadAlbums(chatMid)));
  const title = element("div", "album-view-title");
  title.append(element("h3", "", album.title), element("p", "", `${album.savedCount} 件保存 · ${album.photoCount} 件中`));
  header.append(title);
  panel.append(header);
  const scroller = element("div", "album-scroller scroll-panel");
  const grid = element("div", "gallery");
  const more = button("quiet-button gallery-more", "次の写真を読み込む", async () => {
    more.disabled = true;
    try {
      const page = await request(`/api/album-media?chat=${encodeURIComponent(chatMid)}&album=${encodeURIComponent(album.albumId)}&offset=${offset}&limit=60`);
      for (const file of page.items) grid.append(galleryItem(file));
      offset = page.nextOffset;
      if (offset === null) more.remove(); else more.disabled = false;
      more.textContent = `次の写真を読み込む（${grid.children.length} / ${page.total}）`;
    } catch (error) { more.replaceWith(element("p", "error", error.message)); }
  });
  let offset = 0;
  scroller.append(grid);
  panel.append(scroller);
  main.append(panel);
  try {
    const page = await request(`/api/album-media?chat=${encodeURIComponent(chatMid)}&album=${encodeURIComponent(album.albumId)}&offset=0&limit=60`);
    for (const file of page.items) grid.append(galleryItem(file));
    offset = page.nextOffset;
    if (offset !== null) { more.textContent = `次の写真を読み込む（${grid.children.length} / ${page.total}）`; scroller.append(more); }
    else if (!page.items.length) scroller.append(element("p", "empty", "保存済みの写真はありません"));
  } catch (error) { scroller.append(element("p", "error", error.message)); }
}
function profileCard(profile, title = "") {
  const card = element("section", "profile-card");
  const coverUrl = imageUrl(profile.coverPath, profile.mid, "cover");
  const cover = element("div", `profile-cover${coverUrl ? " has-cover" : ""}`);
  if (coverUrl) {
    const image = element("img");
    image.src = coverUrl;
    image.alt = "プロフィール背景";
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => { image.remove(); cover.classList.remove("has-cover"); }, { once: true });
    cover.append(image);
  } else cover.append(element("span", "profile-cover-placeholder", "保存済みのプロフィール背景はありません"));
  const identity = element("div", "profile-identity");
  identity.append(avatar(profile.name, profile.avatarPath, profile.mid, "avatar-profile"));
  const nameBlock = element("div", "profile-name-block");
  nameBlock.append(element("h3", "", title || profile.name), element("p", "", profile.status || "ステータスメッセージなし"));
  identity.append(nameBlock);
  const body = element("div", "profile-body");
  body.append(identity);
  if (profile.mid) body.append(element("p", "profile-mid", `MID: ${profile.mid}`));
  card.append(cover, body);
  return card;
}
async function appendProfileHistory(container, mid) {
  if (!mid) return;
  try {
    const history = await request(`/api/profile-image-history/${encodeURIComponent(mid)}`);
    if (!history.length) return;
    const details = element("details", "profile-history details");
    details.append(element("summary", "", `保存済み画像の履歴（${history.length}件）`));
    const grid = element("div", "profile-history-grid");
    for (const item of history) {
      const card = element("figure", "profile-history-item");
      const image = element("img");
      image.src = item.url;
      image.alt = item.kind === "cover" ? "プロフィール背景" : "プロフィールアイコン";
      image.loading = "lazy";
      card.append(image, element("figcaption", "", `${item.kind === "cover" ? "背景" : "アイコン"} · ${time(item.observed_at)}`));
      grid.append(card);
    }
    details.append(grid);
    container.append(details);
  } catch { /* profile history is optional for older archives */ }
}
async function openContact(contact) {
  selectedMid = contact.mid;
  workspace.classList.add("has-selection");
  const header = renderHeader(contact.name, contact.mid, () => workspace.classList.remove("has-selection"));
  const detail = element("div", "contact-detail scroll-panel");
  detail.append(profileCard(contact));
  if (contact.hasConversation) {
    detail.append(button("quiet-button", `${contact.name}との個人トークを開く`, () => openChat({
      mid: contact.mid,
      name: contact.name,
      type: "PEER",
      avatarPath: contact.avatarPath,
    })));
  } else {
    detail.append(element("p", "list-meta", "保存済みの個人トークはありません"));
  }
  await appendProfileHistory(detail, contact.mid);
  detail.append(metadataDetails({ mid: contact.mid, ...contact.raw }));
  main.replaceChildren(header, detail);
}
async function openOwnProfile() {
  workspace.classList.add("has-selection");
  main.replaceChildren(renderHeader("自分のプロフィール", "", () => workspace.classList.remove("has-selection")));
  const detail = element("div", "contact-detail scroll-panel");
  main.append(detail);
  try {
    const profile = await request("/api/profile");
    detail.append(profileCard(profile));
    await appendProfileHistory(detail, profile.mid);
    detail.append(metadataDetails(profile.raw));
  } catch (error) { detail.append(element("p", "error", error.message)); }
}
$("chats-tab").addEventListener("click", () => setMode("chats"));
$("contacts-tab").addEventListener("click", () => setMode("contacts"));
$("profile-button").addEventListener("click", openOwnProfile);
search.addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadList, 180); });
Promise.all([loadSummary(), loadList()]).catch((error) => main.append(element("p", "error", error.message)));
