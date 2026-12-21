import { supabase } from './supabaseClient.js';
import { OWNER_UUID, OWNER_DISPLAY_NAME } from './config.js';
import {
  loadMessages,
  loadMessagesSince,
  loadLatestMessageMeta,
  loadInboxSince,
  loadRecentMessages,
  setAvatar,
  createAvatar,
  sendTextMessage,
  sendImageMessage,
  subscribeToThread,
  subscribeToOwnerInbox,
  unsubscribeFromThread,
  broadcastTyping,
  renderMessageNode,
  markThreadRead,
  getReadStates,
  getMyReadStates,
  getUnreadCount,
  quoteSnippet,
} from './chat.js?v=20261221a';
import { trackPresence, subscribeOnlineUsers } from './presence.js?v=20261221a';
import { logConn } from './connlog.js?v=20261221a';
import { cleanupOrphanImages } from './cleanup.js?v=20261221a';

const loadingView = document.getElementById('loading-view');
const loginView = document.getElementById('login-view');
const appView = document.getElementById('app-view');
const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const loginBtn = document.getElementById('login-btn');
const logoutBtn = document.getElementById('logout-btn');
const bgToggleBtn = document.getElementById('bg-toggle-btn');
const ownerCollapseBtn = document.getElementById('owner-collapse-btn');
const maximizeBtn = document.getElementById('maximize-btn');

const meAvatar = document.getElementById('me-avatar');
const topbarSearch = document.getElementById('topbar-search');
const searchInput = document.getElementById('search-input');

const headerPeerInfo = document.getElementById('header-peer-info');
const headerPeerAvatar = document.getElementById('header-peer-avatar');
const headerPeerDot = document.getElementById('header-peer-dot');
const headerPeerName = document.getElementById('header-peer-name');
const headerPeerStatus = document.getElementById('header-peer-status');

const ownerInfoPanel = document.getElementById('owner-info-panel');
const ownerInfoAvatar = document.getElementById('owner-info-avatar');
const ownerInfoDot = document.getElementById('owner-info-dot');
const ownerInfoName = document.getElementById('owner-info-name');
const ownerInfoStatus = document.getElementById('owner-info-status');

const mainAreaEl = document.getElementById('main-area');
const friendListEl = document.getElementById('friend-list');
const filterBtn = document.getElementById('filter-btn');
const collapseBtn = document.getElementById('collapse-btn');
const filterPanel = document.getElementById('filter-panel');
const friendItemsEl = document.getElementById('friend-items');
const panelDivider = document.getElementById('panel-divider');
const chatPanelHeader = document.getElementById('chat-panel-header');
const showListBtn = document.getElementById('show-list-btn');
const chatPlaceholder = document.getElementById('chat-placeholder');
const chatBody = document.getElementById('chat-body');
const chatBackground = document.getElementById('chat-background');
const chatBackgroundVideo = document.getElementById('chat-background-video');
const chatBackgroundFade = document.getElementById('chat-background-fade');
const messageListEl = document.getElementById('message-list');

const imagePreview = document.getElementById('image-preview');
const imagePreviewList = document.getElementById('image-preview-list');
const imageLightbox = document.getElementById('image-lightbox');
const imageLightboxImg = document.getElementById('image-lightbox-img');

const replyPreview = document.getElementById('reply-preview');
const replyPreviewText = document.getElementById('reply-preview-text');
const replyCancelBtn = document.getElementById('reply-cancel-btn');
const typingIndicatorEl = document.getElementById('typing-indicator');

const composer = document.getElementById('composer');
const textInput = document.getElementById('text-input');
const imageInput = document.getElementById('image-input');

const ORIGINAL_TITLE = document.title;

let currentUser = null;
let currentIsOwner = false;
let currentThreadFriendId = null;
let currentChannel = null;
let ownerInboxChannel = null;

let messageMap = new Map();
let replyingTo = null; // { id, snippet }
let peerLastReadAt = null;
let friendDisplayNames = new Map();
let onlineIds = new Set();
let titleFlashTimer = null;
let allFriends = [];
let selectedFriendId = null; // 清單上被點選（高亮）的朋友，點擊當下就更新，不用等對話串載入完
let searchTerm = '';

function isMobile() {
  return window.matchMedia('(max-width: 640px)').matches;
}

// 觸控裝置（沒有實體鍵盤/Shift 鍵）判斷，跟視窗寬度無關——
// 電腦把視窗縮小依然是滑鼠鍵盤操作，Enter 應該正常送出
function isTouchDevice() {
  return window.matchMedia('(pointer: coarse)').matches;
}

// ---------- Login / logout ----------

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.textContent = '';
  loginBtn.disabled = true;

  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;

  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  loginBtn.disabled = false;

  if (error) {
    loginError.textContent = '登入失敗，請檢查帳號密碼';
    return;
  }

  await initApp(data.user);
});

logoutBtn.addEventListener('click', async () => {
  await supabase.auth.signOut();
  // 整頁重新整理，確保上一個帳號的所有殘留狀態（訂閱、進行中的讀取）都被清乾淨，
  // 不會在切換帳號時互相污染畫面
  location.reload();
});

// ---------- Composer: reply + send + Enter-to-send ----------

textInput.addEventListener('keydown', (e) => {
  // 觸控裝置沒有 Shift 鍵可以配合換行，Enter 一律當作換行，送出訊息一定要按送出鈕；
  // 電腦不管視窗多窄都還是鍵盤滑鼠操作，Enter 照常送出
  if (e.key === 'Enter' && !e.shiftKey && !isTouchDevice()) {
    e.preventDefault();
    composer.requestSubmit();
  }
});

let lastTypingSentAt = 0;

textInput.addEventListener('input', () => {
  textInput.style.height = 'auto';
  textInput.style.height = Math.min(textInput.scrollHeight, 120) + 'px';

  const now = Date.now();
  if (currentChannel && now - lastTypingSentAt > 1500) {
    lastTypingSentAt = now;
    broadcastTyping(currentChannel, currentUser.id);
  }
});

let typingTimeout = null;

function showTypingIndicator() {
  const name = currentIsOwner ? (friendDisplayNames.get(currentThreadFriendId) ?? '對方') : OWNER_DISPLAY_NAME;
  typingIndicatorEl.textContent = `${name} 正在輸入…`;
  typingIndicatorEl.classList.remove('hidden');
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    typingIndicatorEl.classList.add('hidden');
  }, 3000);
}

function hideTypingIndicator() {
  clearTimeout(typingTimeout);
  typingIndicatorEl.classList.add('hidden');
}

replyCancelBtn.addEventListener('click', () => {
  clearReply();
});

function setReply(row) {
  replyingTo = { id: row.id, snippet: quoteSnippet(row) };
  replyPreviewText.textContent = replyingTo.snippet;
  replyPreview.classList.remove('hidden');
  textInput.focus();
}

function clearReply() {
  replyingTo = null;
  replyPreview.classList.add('hidden');
}

// 準備傳送的圖片（可以多張）。選檔、貼上都會累加進來，每張可以單獨移除。
const MAX_IMAGES = 10;
let pendingImages = []; // [{ file, url }]

function addPendingImages(files) {
  let skipped = 0;
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    if (pendingImages.length >= MAX_IMAGES) {
      skipped++;
      continue;
    }
    pendingImages.push({ file, url: URL.createObjectURL(file) });
  }
  renderImagePreview();
  if (skipped) alert(`一次最多傳 ${MAX_IMAGES} 張圖片，多的 ${skipped} 張沒有加入。`);
}

function removePendingImage(entry) {
  URL.revokeObjectURL(entry.url);
  pendingImages = pendingImages.filter((e) => e !== entry);
  renderImagePreview();
}

// 傳送時把圖片交出去（圖片網址不需要再保留）
function takePendingImages() {
  const files = pendingImages.map((e) => e.file);
  clearImagePreview();
  return files;
}

function renderImagePreview() {
  imagePreviewList.innerHTML = '';
  imagePreview.classList.toggle('hidden', pendingImages.length === 0);

  for (const entry of pendingImages) {
    const thumb = document.createElement('div');
    thumb.className = 'preview-thumb';

    const img = document.createElement('img');
    img.src = entry.url;
    img.alt = entry.file.name;
    thumb.appendChild(img);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'preview-remove';
    remove.title = '移除這張';
    remove.textContent = '×';
    remove.addEventListener('click', () => removePendingImage(entry));
    thumb.appendChild(remove);

    imagePreviewList.appendChild(thumb);
  }
}

function clearImagePreview() {
  for (const entry of pendingImages) URL.revokeObjectURL(entry.url);
  pendingImages = [];
  imageInput.value = '';
  renderImagePreview();
}

textInput.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) {
    e.preventDefault();
    addPendingImages(files);
  }
});

imageInput.addEventListener('change', () => {
  addPendingImages([...imageInput.files]);
  imageInput.value = ''; // 清空，之後選同一張檔案也會再觸發
});

messageListEl.addEventListener('click', (e) => {
  if (e.target.tagName === 'IMG' && e.target.closest('.bubble')) {
    imageLightboxImg.src = e.target.src;
    imageLightbox.classList.remove('hidden');
  }
});

imageLightbox.addEventListener('click', () => {
  imageLightbox.classList.add('hidden');
  imageLightboxImg.src = '';
});

// 送出時「當下」就取出內容並清空輸入框：
// - 連按 Enter 時第二次輸入框已經是空的，不會重複送出
// - 網路慢的時候可以繼續打下一則，不會被鎖住或在送出完成時被一起清掉
// 實際傳送排進佇列，依序執行（避免兩則訊息在網路上互相超車、順序錯亂），
// 傳送失敗才把內容放回輸入框。
let sendQueue = Promise.resolve();

composer.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!currentThreadFriendId) return;

  const text = textInput.value.trim();
  const reply = replyingTo;
  if (!text && pendingImages.length === 0) return;

  // 送出當下就固定好對象，之後就算切換聊天室也不會送錯人
  const friendId = currentThreadFriendId;
  const senderId = currentUser.id;

  textInput.value = '';
  textInput.style.height = 'auto';
  const files = takePendingImages();
  clearReply();

  sendQueue = sendQueue.then(async () => {
    // 每張圖片各自是一則訊息，依序傳；失敗時只把「還沒送出去」的放回輸入框
    let sentImages = 0;
    let textSent = false;
    try {
      for (const file of files) {
        // 回覆只掛在第一則訊息上
        const replyId = sentImages === 0 ? (reply?.id ?? null) : null;
        await sendImageMessage(friendId, senderId, file, replyId);
        sentImages++;
      }
      if (text) {
        await sendTextMessage(friendId, senderId, text, sentImages === 0 ? (reply?.id ?? null) : null);
        textSent = true;
      }
    } catch (err) {
      alert('傳送失敗：' + err.message);
      restoreUnsent({
        text: textSent ? '' : text,
        files: files.slice(sentImages),
        reply: sentImages === 0 ? reply : null,
      });
    }
  });
});

// 傳送失敗時把沒送出去的內容放回輸入框（輸入框已經有新內容的話，接在前面不蓋掉）
function restoreUnsent({ text, files = [], reply }) {
  if (text) {
    textInput.value = textInput.value ? `${text}\n${textInput.value}` : text;
    textInput.dispatchEvent(new Event('input'));
  }
  if (files.length) addPendingImages(files);
  if (reply && !replyingTo) {
    replyingTo = reply;
    replyPreviewText.textContent = reply.snippet;
    replyPreview.classList.remove('hidden');
  }
}

// ---------- Notifications ----------

function startTitleFlash() {
  if (titleFlashTimer) return;
  let flashOn = false;
  titleFlashTimer = setInterval(() => {
    document.title = flashOn ? ORIGINAL_TITLE : '💬 新訊息';
    flashOn = !flashOn;
  }, 1000);
}

function stopTitleFlash() {
  if (titleFlashTimer) {
    clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  document.title = ORIGINAL_TITLE;
}

function isPageActive() {
  return !document.hidden && document.hasFocus();
}

function markCurrentThreadReadIfActive() {
  if (currentThreadFriendId && isPageActive()) {
    markThreadRead(currentThreadFriendId, currentUser.id).catch(() => {});
  }
}

document.addEventListener('visibilitychange', () => {
  logConn('visibility', document.hidden ? 'hidden' : 'visible');
  if (!document.hidden) {
    stopTitleFlash();
    markCurrentThreadReadIfActive();
    syncThread('visible', true);
    checkInbox('visible');
  }
});

window.addEventListener('focus', () => {
  markCurrentThreadReadIfActive();
  syncThread('focus', true);
});

window.addEventListener('online', () => {
  logConn('network', 'online');
  syncThread('online', true);
  checkInbox('online');
});

window.addEventListener('offline', () => logConn('network', 'offline'));

function notify(title, body) {
  if (document.hidden) startTitleFlash();
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(title, { body });
  }
}

// 補抓到漏掉的訊息時，一個對話只跳一則摘要通知，不會一次跳好幾則
function summaryBody(count) {
  return count === 1 ? '傳來一則新訊息' : `傳來 ${count} 則新訊息`;
}

// ---------- Online presence ----------

function setHeaderPresence(isOnline) {
  headerPeerDot.classList.toggle('online', isOnline);
  headerPeerStatus.textContent = isOnline ? '上線中' : '離線';
}

function updateOnlineUI() {
  if (currentIsOwner) {
    friendItemsEl.querySelectorAll('.friend-item').forEach((item) => {
      const dot = item.querySelector('.status-dot');
      if (dot) dot.classList.toggle('online', onlineIds.has(item.dataset.friendId));
    });
    if (currentThreadFriendId) setHeaderPresence(onlineIds.has(currentThreadFriendId));
  } else {
    const ownerOnline = onlineIds.has(OWNER_UUID);
    ownerInfoDot.classList.toggle('online', ownerOnline);
    ownerInfoStatus.textContent = ownerOnline ? '上線中' : '離線';
    setHeaderPresence(ownerOnline);
  }
}

// ---------- Sidebar: collapse, resize divider, filter panel ----------

const SIDEBAR_COLLAPSED_KEY = 'chatweb-sidebar-collapsed';
const SIDEBAR_WIDTH_KEY = 'chatweb-sidebar-width-v2'; // 版面改版後清單變寬，舊的寬度設定不再沿用
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 480;
const HIDDEN_FRIENDS_KEY = 'chatweb-hidden-friends';

function loadHiddenFriendIds() {
  try {
    return new Set(JSON.parse(localStorage.getItem(HIDDEN_FRIENDS_KEY)) || []);
  } catch {
    return new Set();
  }
}

let hiddenFriendIds = loadHiddenFriendIds();

// 聊天室頂端列：有開啟對話時一定顯示（對方頭像、名字、上線狀態）；
// owner 把清單收合時，即使還沒選對話也要顯示，因為「返回清單」鈕在這一列裡
function updateChatHeader() {
  const collapsed = mainAreaEl.classList.contains('sidebar-collapsed');
  // 手機上朋友端沒有清單可以返回（只有一個聊天對象），所以不顯示
  const showBack = collapsed && (currentIsOwner || !isMobile());
  showListBtn.classList.toggle('hidden', !showBack);
  chatPanelHeader.classList.toggle('hidden', !(currentThreadFriendId || showBack));
}

function setSidebarCollapsed(collapsed, persist) {
  mainAreaEl.classList.toggle('sidebar-collapsed', collapsed);
  updateChatHeader();
  if (persist) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
}

collapseBtn.addEventListener('click', () => setSidebarCollapsed(true, true));
ownerCollapseBtn.addEventListener('click', () => setSidebarCollapsed(true, true));
showListBtn.addEventListener('click', () => setSidebarCollapsed(false, true));

filterBtn.addEventListener('click', () => {
  filterPanel.classList.toggle('hidden');
});

function renderFilterPanel() {
  filterPanel.innerHTML = '';
  for (const friend of allFriends) {
    const row = document.createElement('label');
    row.className = 'filter-row';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = !hiddenFriendIds.has(friend.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) hiddenFriendIds.delete(friend.id);
      else hiddenFriendIds.add(friend.id);
      localStorage.setItem(HIDDEN_FRIENDS_KEY, JSON.stringify([...hiddenFriendIds]));
      renderFriendItems();
    });

    const name = document.createElement('span');
    name.textContent = friend.display_name;

    row.appendChild(checkbox);
    row.appendChild(name);
    filterPanel.appendChild(row);
  }
}

let dividerDragging = false;

panelDivider.addEventListener('mousedown', (e) => {
  dividerDragging = true;
  panelDivider.classList.add('dragging');
  e.preventDefault();
});

document.addEventListener('mousemove', (e) => {
  if (!dividerDragging) return;
  const rect = mainAreaEl.getBoundingClientRect();
  const width = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, e.clientX - rect.left));
  friendListEl.style.width = width + 'px';
});

document.addEventListener('mouseup', () => {
  if (!dividerDragging) return;
  dividerDragging = false;
  panelDivider.classList.remove('dragging');
  localStorage.setItem(SIDEBAR_WIDTH_KEY, friendListEl.style.width);
});

// ---------- App init ----------

async function initApp(user) {
  currentUser = user;
  loadingView.classList.add('hidden');
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');

  currentIsOwner = user.id === OWNER_UUID;

  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    Notification.requestPermission();
  }

  trackPresence(user.id);
  subscribeOnlineUsers((ids) => {
    onlineIds = ids;
    updateOnlineUI();
  });

  if (currentIsOwner) {
    setAvatar(meAvatar, OWNER_DISPLAY_NAME);
    topbarSearch.classList.remove('hidden');
    ownerInfoPanel.classList.add('hidden');
    headerPeerInfo.classList.add('hidden');
    friendListEl.classList.remove('hidden');
    panelDivider.classList.remove('hidden');
    const savedWidth = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
    if (savedWidth >= SIDEBAR_MIN_WIDTH && savedWidth <= SIDEBAR_MAX_WIDTH) {
      friendListEl.style.width = savedWidth + 'px';
    }
    setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true', false);
    // 先記下目前最新一則訊息的時間點，之後的「定期檢查」只看這個時間點之後的新訊息
    const latest = await loadLatestMessageMeta().catch(() => null);
    inboxCursor = latest?.created_at ?? null;
    if (latest) rememberInboxId(latest.id); // 邊界那一則登入前就存在，不算新訊息
    await renderFriendList();
    ownerInboxChannel = subscribeToOwnerInbox(handleOwnerInboxInsert, (status) => {
      logConn('inbox-channel', status);
      if (status === 'SUBSCRIBED') checkInbox('subscribed');
    });
    scheduleImageCleanup();
  } else {
    friendListEl.classList.add('hidden');
    // 手機一次只顯示一個畫面，朋友端固定直接進聊天室；電腦版跟 owner 一樣可收合，並記住
    setSidebarCollapsed(isMobile() || localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true', false);
    ownerInfoPanel.classList.remove('hidden');
    ownerInfoName.textContent = OWNER_DISPLAY_NAME;
    setAvatar(ownerInfoAvatar, OWNER_DISPLAY_NAME);
    headerPeerInfo.classList.remove('hidden');
    headerPeerName.textContent = OWNER_DISPLAY_NAME;
    setAvatar(headerPeerAvatar, OWNER_DISPLAY_NAME);
    const { data: myRow } = await supabase
      .from('friends')
      .select('*')
      .eq('id', user.id)
      .single();
    setAvatar(meAvatar, myRow?.display_name ?? '我');
    await openThread(user.id, myRow?.background_image);
  }

  startPolling();
}

// ---------- 圖片清理（owner 登入時，清掉訊息已被 7 天自動清除的殘留圖片）----------

const CLEANUP_KEY = 'chatweb-last-image-cleanup';
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

function scheduleImageCleanup() {
  // 等聊天室載入完再跑，不跟開啟畫面搶資源；6 小時內跑過就不重複跑
  setTimeout(async () => {
    const last = Number(localStorage.getItem(CLEANUP_KEY)) || 0;
    if (Date.now() - last < CLEANUP_INTERVAL_MS) return;

    try {
      const result = await cleanupOrphanImages(supabase);
      localStorage.setItem(CLEANUP_KEY, String(Date.now()));
      logConn('image-cleanup', JSON.stringify(result));
    } catch (err) {
      logConn('image-cleanup-error', err.message);
    }
  }, 15000);
}

// ---------- Owner inbox（其他對話串的新訊息：未讀數字 + 通知）----------

let inboxCursor = null; // 上次檢查時看到的最新訊息時間（資料庫原始字串）
let inboxChecking = false;
const seenInboxIds = new Set(); // 已經處理過的訊息 ID，避免即時推送和定期檢查重複處理

function rememberInboxId(id) {
  seenInboxIds.add(id);
  if (seenInboxIds.size > 1000) {
    const iterator = seenInboxIds.values();
    for (let i = 0; i < 500; i++) seenInboxIds.delete(iterator.next().value);
  }
}

async function handleOwnerInboxInsert(row) {
  if (seenInboxIds.has(row.id)) return;
  rememberInboxId(row.id);

  // 不管是誰傳的、傳到哪個對話串，清單上的「最後一則訊息」都要更新
  const friend = allFriends.find((f) => f.id === row.friend_id);
  if (friend) applyLast(friend, row);

  const incomingElsewhere =
    row.sender_id !== currentUser.id &&
    row.friend_id !== currentThreadFriendId; // 目前開著的對話串由它自己的訂閱處理通知

  if (incomingElsewhere) {
    notify(friendDisplayNames.get(row.friend_id) ?? '朋友', '傳來一則新訊息');
    if (friend) friend.unread = (friend.unread || 0) + 1;
  }

  renderFriendItems();
}

// 重新向資料庫計算指定朋友的未讀數並更新徽章（用資料庫的數字為準，不用累加）
async function refreshUnreadFor(friendIds) {
  const states = await getMyReadStates(OWNER_UUID);
  const lastReadByFriend = new Map(states.map((s) => [s.friend_id, s.last_read_at]));

  for (const fid of friendIds) {
    const friend = allFriends.find((f) => f.id === fid);
    if (!friend) continue;
    friend.unread = await getUnreadCount(fid, lastReadByFriend.get(fid) ?? null, OWNER_UUID);
  }
  renderFriendItems();
}

// 定期檢查／重連／切回前景時呼叫：補抓即時推送漏掉的其他對話串訊息
async function checkInbox(reason) {
  if (!currentIsOwner || !currentUser || inboxChecking) return;
  inboxChecking = true;

  try {
    const rows = await loadInboxSince(inboxCursor);
    if (rows.length) inboxCursor = rows[rows.length - 1].created_at;

    let sawNew = false;
    const foundByFriend = new Map();
    for (const row of rows) {
      if (seenInboxIds.has(row.id)) continue;
      rememberInboxId(row.id);
      sawNew = true;
      if (row.sender_id === currentUser.id) continue;
      if (row.friend_id === currentThreadFriendId) continue; // 目前開著的對話串由 syncThread 處理
      foundByFriend.set(row.friend_id, (foundByFriend.get(row.friend_id) ?? 0) + 1);
    }

    if (sawNew) {
      await refreshLastMessages();
      renderFriendItems();
    }

    if (foundByFriend.size) {
      logConn('inbox-found', `${reason}: ${[...foundByFriend.values()].reduce((a, b) => a + b, 0)} 則`);
      await refreshUnreadFor([...foundByFriend.keys()]);
      for (const [friendId, count] of foundByFriend) {
        notify(friendDisplayNames.get(friendId) ?? '朋友', summaryBody(count));
      }
    }
  } catch (err) {
    logConn('inbox-error', err.message);
  } finally {
    inboxChecking = false;
  }
}

// ---------- 聊天清單：最後一則訊息、時間、排序、搜尋 ----------

function lastFromRow(row) {
  return {
    sender_id: row.sender_id,
    content: row.content ?? null,
    image_path: row.image_path ?? null,
    created_at: row.created_at,
  };
}

// 只在這則訊息比清單上記的更新時才更新，回傳有沒有更新
function applyLast(friend, row) {
  if (friend.last && new Date(friend.last.created_at) >= new Date(row.created_at)) return false;
  friend.last = lastFromRow(row);
  return true;
}

async function refreshLastMessages() {
  const recent = await loadRecentMessages(); // 新的在前，每位朋友只取第一筆
  const lastByFriend = new Map();
  for (const row of recent) {
    if (!lastByFriend.has(row.friend_id)) lastByFriend.set(row.friend_id, lastFromRow(row));
  }
  for (const friend of allFriends) friend.last = lastByFriend.get(friend.id) ?? null;
}

function previewText(friend) {
  const last = friend.last;
  if (!last) return '尚無訊息';
  const body = last.content ? last.content.replace(/\s+/g, ' ').trim() : '📷 圖片';
  return (last.sender_id === currentUser.id ? '你：' : '') + body;
}

function formatListTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';

  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);

  if (dayDiff <= 0) return date.toLocaleTimeString('zh-TW', { hour: 'numeric', minute: '2-digit' });
  if (dayDiff === 1) return '昨天';
  if (dayDiff < 7) return date.toLocaleDateString('zh-TW', { weekday: 'short' });
  return date.toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
}

searchInput.addEventListener('input', () => {
  searchTerm = searchInput.value.trim().toLowerCase();
  renderFriendItems();
});

async function renderFriendList() {
  const { data, error } = await supabase.from('friends').select('*').order('display_name');

  if (error) {
    friendItemsEl.textContent = '朋友名單載入失敗';
    return;
  }

  const myReadStates = await getMyReadStates(OWNER_UUID);
  const lastReadByFriend = new Map(myReadStates.map((s) => [s.friend_id, s.last_read_at]));

  allFriends = [];
  for (const friend of data) {
    friendDisplayNames.set(friend.id, friend.display_name);
    const unread = await getUnreadCount(friend.id, lastReadByFriend.get(friend.id) ?? null, OWNER_UUID);
    allFriends.push({ ...friend, unread, last: null });
  }

  await refreshLastMessages().catch((err) => logConn('last-message-error', err.message));

  renderFilterPanel();
  renderFriendItems();
}

function renderFriendItems() {
  friendItemsEl.innerHTML = '';

  // 跟 Teams 一樣，最近有訊息的排在最上面
  const sorted = [...allFriends].sort((a, b) => {
    const timeA = a.last ? new Date(a.last.created_at).getTime() : 0;
    const timeB = b.last ? new Date(b.last.created_at).getTime() : 0;
    return timeB - timeA || a.display_name.localeCompare(b.display_name, 'zh-TW');
  });

  for (const friend of sorted) {
    if (hiddenFriendIds.has(friend.id)) continue;
    if (searchTerm && !friend.display_name.toLowerCase().includes(searchTerm)) continue;

    const item = document.createElement('div');
    item.className =
      'friend-item' +
      (friend.id === selectedFriendId ? ' active' : '') +
      (friend.unread > 0 ? ' unread' : '');
    item.dataset.friendId = friend.id;

    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'avatar-wrap';
    avatarWrap.appendChild(createAvatar(friend.display_name, 'md'));
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    avatarWrap.appendChild(dot);
    item.appendChild(avatarWrap);

    const main = document.createElement('div');
    main.className = 'friend-main';

    const topRow = document.createElement('div');
    topRow.className = 'friend-row';
    const name = document.createElement('span');
    name.className = 'friend-name';
    name.textContent = friend.display_name;
    const time = document.createElement('span');
    time.className = 'friend-time';
    time.textContent = formatListTime(friend.last?.created_at);
    topRow.append(name, time);

    const bottomRow = document.createElement('div');
    bottomRow.className = 'friend-row';
    const preview = document.createElement('span');
    preview.className = 'friend-preview';
    preview.textContent = previewText(friend);
    const badge = document.createElement('span');
    badge.className = 'unread-badge' + (friend.unread > 0 ? '' : ' hidden');
    badge.textContent = String(friend.unread);
    bottomRow.append(preview, badge);

    main.append(topRow, bottomRow);
    item.appendChild(main);

    item.addEventListener('click', () => {
      selectedFriendId = friend.id;
      friendItemsEl.querySelectorAll('.friend-item').forEach((el) => el.classList.remove('active'));
      item.classList.add('active');
      item.classList.remove('unread');
      friend.unread = 0;
      badge.textContent = '0';
      badge.classList.add('hidden');
      if (isMobile()) setSidebarCollapsed(true, false);
      openThread(friend.id, friend.background_image);
    });

    friendItemsEl.appendChild(item);
  }

  updateOnlineUI();
}

// ---------- Background (image or looping video) ----------

// 背景開關：想低調的時候可以關掉，設定會記住。關閉時連影片都不載入。
const BG_ENABLED_KEY = 'chatweb-bg-enabled';
let backgroundEnabled = localStorage.getItem(BG_ENABLED_KEY) !== 'false';
let currentBackgroundPath = null;

function updateBgToggleUI() {
  bgToggleBtn.classList.toggle('off', !backgroundEnabled);
  bgToggleBtn.title = backgroundEnabled ? '背景圖：開（點擊關閉）' : '背景圖：關（點擊開啟）';
}

bgToggleBtn.addEventListener('click', () => {
  backgroundEnabled = !backgroundEnabled;
  localStorage.setItem(BG_ENABLED_KEY, String(backgroundEnabled));
  updateBgToggleUI();
  applyBackground(currentBackgroundPath);
});
updateBgToggleUI();

function applyBackground(path) {
  currentBackgroundPath = path;
  chatBackgroundVideo.pause();
  chatBackgroundVideo.removeAttribute('src');
  chatBackgroundVideo.load();
  chatBackgroundVideo.classList.add('hidden');
  chatBackground.classList.remove('hidden');
  chatBackground.style.backgroundImage = 'none';
  chatBackgroundFade.classList.add('hidden');

  if (!path || !backgroundEnabled) return;

  chatBackgroundFade.classList.remove('hidden');

  if (/\.(mp4|webm)$/i.test(path)) {
    chatBackground.classList.add('hidden');
    chatBackgroundVideo.classList.remove('hidden');
    chatBackgroundVideo.src = path;
    chatBackgroundVideo.play().catch(() => {});
  } else {
    chatBackground.style.backgroundImage = `url('${path}')`;
  }
}

// ---------- Thread ----------

let threadToken = 0;
let threadReady = false; // 目前對話串的歷史訊息是否載入完成（載入中不做補抓，避免重複插入）

function latestKnownCreatedAt() {
  let latest = null;
  let latestTime = -Infinity;
  for (const row of messageMap.values()) {
    const time = new Date(row.created_at).getTime();
    if (time > latestTime) {
      latestTime = time;
      latest = row.created_at; // 保留資料庫原始字串（含微秒）
    }
  }
  return latest;
}

// 依訊息時間插入到正確位置（即時推送、補抓的訊息到達順序不一定等於時間順序）
function insertMessageNode(node, row) {
  const time = new Date(row.created_at).getTime();
  const rows = messageListEl.querySelectorAll('.msg-row');

  for (let i = rows.length - 1; i >= 0; i--) {
    const other = messageMap.get(rows[i].dataset.messageId);
    if (other && new Date(other.created_at).getTime() <= time) {
      rows[i].after(node);
      return;
    }
  }

  const first = messageListEl.querySelector('.msg-row');
  if (first) first.before(node);
  else messageListEl.appendChild(node);
}

// 對話串裡「不是我」的那一方的名字：owner 看到的是朋友，朋友看到的是 owner
function peerDisplayName() {
  return currentIsOwner ? (friendDisplayNames.get(currentThreadFriendId) ?? '') : OWNER_DISPLAY_NAME;
}

function buildMessageNode(row) {
  return renderMessageNode(row, currentUser.id, currentIsOwner, {
    repliedRow: row.reply_to ? messageMap.get(row.reply_to) : null,
    onReply: setReply,
    senderName: peerDisplayName(),
  });
}

async function replaceMessageNode(row, token) {
  const oldNode = messageListEl.querySelector(`[data-message-id="${row.id}"]`);
  if (!oldNode) return;
  const newNode = await buildMessageNode(row);
  if (token !== threadToken) return;
  oldNode.replaceWith(newNode);
}

async function openThread(friendId, backgroundImage) {
  const myToken = ++threadToken;
  threadReady = false;

  if (currentChannel) {
    await unsubscribeFromThread(currentChannel);
    currentChannel = null;
  }
  if (myToken !== threadToken) return; // 切換到別的對話串了，這次呼叫作廢

  currentThreadFriendId = friendId;
  clearReply();
  clearImagePreview();
  hideTypingIndicator();
  chatPlaceholder.classList.add('hidden');
  chatBody.classList.remove('hidden');
  composer.classList.remove('hidden');
  messageListEl.innerHTML = '';
  messageMap = new Map();

  applyBackground(backgroundImage);

  updateChatHeader();
  if (currentIsOwner) {
    const peerName = friendDisplayNames.get(friendId) ?? '';
    headerPeerInfo.classList.remove('hidden');
    headerPeerName.textContent = peerName;
    setAvatar(headerPeerAvatar, peerName);
    setHeaderPresence(onlineIds.has(friendId));
  }

  const peerId = currentIsOwner ? friendId : OWNER_UUID;

  let rows;
  let readStates;
  try {
    [rows, readStates] = await Promise.all([loadMessages(friendId), getReadStates(friendId)]);
  } catch (err) {
    // 開啟時剛好網路不穩：不要停在一片空白，幾秒後自動重試
    logConn('thread-load-error', err.message);
    setTimeout(() => {
      if (myToken === threadToken) openThread(friendId, backgroundImage);
    }, 5000);
    return;
  }
  if (myToken !== threadToken) return; // 切換到別的對話串了，這次呼叫作廢

  const myOldLastRead = readStates.find((s) => s.reader_id === currentUser.id)?.last_read_at ?? null;
  peerLastReadAt = readStates.find((s) => s.reader_id === peerId)?.last_read_at ?? null;

  let dividerPlaced = false;
  for (const row of rows) {
    messageMap.set(row.id, row);

    if (!dividerPlaced && myOldLastRead && row.sender_id !== currentUser.id && row.created_at > myOldLastRead) {
      const divider = document.createElement('div');
      divider.className = 'unread-divider';
      divider.textContent = '以下訊息未讀';
      messageListEl.appendChild(divider);
      dividerPlaced = true;
    }

    const node = await buildMessageNode(row);
    if (myToken !== threadToken) return; // 切換到別的對話串了，這次呼叫作廢
    messageListEl.appendChild(node);
  }
  scrollToBottom();
  updateReadReceipt();

  if (isPageActive()) {
    markThreadRead(friendId, currentUser.id).catch(() => {});
  }

  threadReady = true;

  currentChannel = subscribeToThread(friendId, {
    onInsert: async (row) => {
      if (myToken !== threadToken) return;
      if (messageMap.has(row.id)) return; // 已經被補抓機制加進來了
      messageMap.set(row.id, row);
      const node = await buildMessageNode(row);
      if (myToken !== threadToken) return;
      if (messageListEl.querySelector(`[data-message-id="${row.id}"]`)) return;
      insertMessageNode(node, row);
      scrollToBottom();
      updateReadReceipt();

      if (row.sender_id !== currentUser.id) {
        const senderName = currentIsOwner ? (friendDisplayNames.get(friendId) ?? '朋友') : OWNER_DISPLAY_NAME;
        notify(senderName, '傳來一則新訊息');
        if (isPageActive()) {
          markThreadRead(friendId, currentUser.id).catch(() => {});
        }
      }
    },
    onUpdate: async (row) => {
      if (myToken !== threadToken) return;
      messageMap.set(row.id, row);
      await replaceMessageNode(row, myToken);
      updateReadReceipt(); // 重新繪製的訊息泡泡會丟掉「已讀」字樣，要補回去
    },
    onDelete: (row) => {
      if (myToken !== threadToken) return;
      messageMap.delete(row.id);
      const node = messageListEl.querySelector(`[data-message-id="${row.id}"]`);
      if (node) node.remove();
      updateReadReceipt();
      // 刪掉的可能是清單上顯示的「最後一則訊息」，重新計算
      if (currentIsOwner) {
        refreshLastMessages().then(renderFriendItems).catch(() => {});
      }
    },
    onReadStateChange: (state) => {
      if (myToken !== threadToken) return;
      if (state.reader_id !== peerId) return;
      peerLastReadAt = state.last_read_at;
      updateReadReceipt();
    },
    onTyping: (senderId) => {
      if (myToken !== threadToken) return;
      if (senderId === currentUser.id) return;
      showTypingIndicator();
    },
    onStatus: (status) => {
      if (myToken !== threadToken) return;
      logConn('thread-channel', status);
      // 連線建立（包含斷線後重連）就補抓一次：涵蓋「讀完歷史到接上即時連線之間」以及斷線期間漏掉的訊息
      if (status === 'SUBSCRIBED') syncThread('subscribed', true);
    },
  });
}

// ---------- 補抓：即時推送漏掉的訊息 ----------
// 即時推送（WebSocket）斷線期間的訊息不會補發。這裡在「連線建立/重連、切回前景、網路恢復、
// 定期檢查」時，主動向資料庫確認有沒有漏掉的訊息；light 只抓新訊息，full 會完整比對
// （包含被刪除、被編輯的訊息）。

let syncing = false;
let syncAgain = null; // 同步進行中又被要求時，記下來，做完再補跑一次

async function syncThread(reason, full) {
  if (!currentUser || !currentThreadFriendId || !threadReady) return;

  if (syncing) {
    syncAgain = { reason, full: full || syncAgain?.full === true };
    return;
  }
  syncing = true;

  const friendId = currentThreadFriendId;
  const token = threadToken;
  const peerId = currentIsOwner ? friendId : OWNER_UUID;

  try {
    // 開始查詢「之前」就已經在畫面上的訊息：只有這些訊息才能判定為「已被刪除」，
    // 查詢期間剛由即時推送加進來的訊息不會被誤刪
    const knownBefore = new Set(messageMap.keys());
    const since = full ? null : latestKnownCreatedAt();

    const [rows, readStates] = await Promise.all([
      since ? loadMessagesSince(friendId, since) : loadMessages(friendId),
      getReadStates(friendId),
    ]);
    if (token !== threadToken || friendId !== currentThreadFriendId) return;

    let changed = false;

    // 對方的已讀進度只往前推
    const peerRead = readStates.find((s) => s.reader_id === peerId)?.last_read_at ?? null;
    if (peerRead && (!peerLastReadAt || new Date(peerRead) > new Date(peerLastReadAt))) {
      peerLastReadAt = peerRead;
      changed = true;
    }

    let addedCount = 0;
    const addedFromOthers = [];

    for (const row of rows) {
      const existing = messageMap.get(row.id);

      if (existing) {
        if (full && (existing.content !== row.content || existing.edited_at !== row.edited_at)) {
          messageMap.set(row.id, row);
          await replaceMessageNode(row, token);
          changed = true;
        }
        continue;
      }

      messageMap.set(row.id, row);
      const node = await buildMessageNode(row);
      if (token !== threadToken) return;
      if (!messageListEl.querySelector(`[data-message-id="${row.id}"]`)) insertMessageNode(node, row);
      addedCount++;
      if (row.sender_id !== currentUser.id) addedFromOthers.push(row);
    }

    let removedCount = 0;
    if (full) {
      const serverIds = new Set(rows.map((row) => row.id));
      for (const id of knownBefore) {
        if (serverIds.has(id) || !messageMap.has(id)) continue;
        messageMap.delete(id);
        messageListEl.querySelector(`[data-message-id="${id}"]`)?.remove();
        removedCount++;
      }
    }

    if (addedCount || removedCount || changed) updateReadReceipt();

    if (addedCount) {
      scrollToBottom();
      logConn('sync-found', `${reason}: 補抓到 ${addedCount} 則`);

      if (addedFromOthers.length) {
        if (isPageActive()) {
          markThreadRead(friendId, currentUser.id).catch(() => {});
        } else {
          const senderName = currentIsOwner ? (friendDisplayNames.get(friendId) ?? '朋友') : OWNER_DISPLAY_NAME;
          notify(senderName, summaryBody(addedFromOthers.length));
        }
      }
    }
    if (removedCount) logConn('sync-removed', `${reason}: 移除 ${removedCount} 則`);
  } catch (err) {
    logConn('sync-error', `${reason}: ${err.message}`);
  } finally {
    syncing = false;
    if (syncAgain) {
      const next = syncAgain;
      syncAgain = null;
      syncThread(next.reason, next.full);
    }
  }
}

// ---------- 定期檢查 ----------
// 即時連線因為任何原因無聲壞掉時的保險：每 25 秒只問一次「有沒有新訊息」（資料量很小），
// 每 5 次（約 2 分鐘）做一次完整比對。

const POLL_INTERVAL_MS = 25000;
const FULL_SYNC_EVERY = 5;
let pollTimer = null;
let pollCount = 0;

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!navigator.onLine) return;
    pollCount++;
    syncThread('poll', pollCount % FULL_SYNC_EVERY === 0);
    checkInbox('poll');
  }, POLL_INTERVAL_MS);
}

// 已讀只顯示在「對方最後看過的那一則我傳的訊息」上，
// 之後我再傳新訊息，已讀會停留在原本那一則，不會跟著消失
function updateReadReceipt() {
  const peerReadTime = peerLastReadAt ? new Date(peerLastReadAt).getTime() : null;
  let lastReadReceipt = null;

  messageListEl.querySelectorAll('.msg-row.mine').forEach((el) => {
    const receipt = el.querySelector('.read-receipt');
    if (!receipt) return;
    receipt.textContent = '';

    const row = messageMap.get(el.dataset.messageId);
    if (peerReadTime !== null && row && new Date(row.created_at).getTime() <= peerReadTime) {
      lastReadReceipt = receipt;
    }
  });

  if (lastReadReceipt) lastReadReceipt.textContent = '已讀';
}

function scrollToBottom() {
  messageListEl.scrollTop = messageListEl.scrollHeight;
}

// ---------- 視窗大小：桌面版可拖曳調整，並記住 ----------

// 版面改成 Teams 風格後預設尺寸變大，所以換新的儲存鍵，舊版記錄的小尺寸不再沿用
const SIZE_KEY = 'chatweb-panel-size-v2';
try {
  localStorage.removeItem('chatweb-panel-size');
} catch {
  // localStorage 不可用就算了
}

(() => {
  // 手機版一律滿版鋪開，不套用「記住大小」，也清掉任何殘留的 inline 尺寸
  if (isMobile()) {
    appView.style.width = '';
    appView.style.height = '';
    return;
  }
  try {
    const saved = JSON.parse(localStorage.getItem(SIZE_KEY));
    if (saved?.width && saved?.height) {
      appView.style.width = saved.width + 'px';
      appView.style.height = saved.height + 'px';
    }
  } catch {
    // ignore malformed/missing saved size
  }
})();

// 滿版：視窗鋪滿整個瀏覽器。不會動到「記住的視窗大小」，取消滿版就回到原本的大小。
const MAXIMIZED_KEY = 'chatweb-maximized';

function setMaximized(on) {
  appView.classList.toggle('maximized', on);
  maximizeBtn.title = on ? '還原視窗大小' : '滿版';
  localStorage.setItem(MAXIMIZED_KEY, String(on));
}

maximizeBtn.addEventListener('click', () => setMaximized(!appView.classList.contains('maximized')));
setMaximized(localStorage.getItem(MAXIMIZED_KEY) === 'true');

new ResizeObserver(() => {
  if (isMobile()) return;
  if (appView.classList.contains('maximized')) return; // 滿版的尺寸不要存成「視窗大小」
  localStorage.setItem(
    SIZE_KEY,
    JSON.stringify({ width: appView.offsetWidth, height: appView.offsetHeight })
  );
}).observe(appView);

// 進站時如果已經有登入 session 就直接進 app，不用重新輸入密碼；
// 確認前先顯示 loading 畫面，避免閃過一下登入頁再跳轉
const { data: { session } } = await supabase.auth.getSession();
if (session) {
  await initApp(session.user);
} else {
  loadingView.classList.add('hidden');
  loginView.classList.remove('hidden');
}
