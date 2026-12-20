import { supabase } from './supabaseClient.js';

const BUCKET = 'chat-images';

export async function loadMessages(friendId) {
  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('friend_id', friendId)
    .order('created_at', { ascending: true });

  if (error) throw error;
  return data;
}

// 只抓某個時間點「之後」的新訊息（用 >= 讓邊界那一筆也回來，由呼叫端依訊息 ID 去重，
// 避免同一毫秒內的兩則訊息被漏掉）。since 要傳資料庫回傳的原始字串，不要轉成 Date，
// 否則微秒會被截斷。
export async function loadMessagesSince(friendId, since) {
  let query = supabase
    .from('messages')
    .select('*')
    .eq('friend_id', friendId)
    .order('created_at', { ascending: true });

  if (since) query = query.gte('created_at', since);

  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export async function loadLatestMessageMeta() {
  const { data, error } = await supabase
    .from('messages')
    .select('id, created_at')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return data[0] ?? null;
}

// owner 專用：最近的訊息（新的在前），用來算每位朋友「最後一則訊息」的摘要和時間
export async function loadRecentMessages(limit = 1000) {
  const { data, error } = await supabase
    .from('messages')
    .select('friend_id, sender_id, content, image_path, created_at')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data;
}

// owner 專用：跨所有對話串，只回傳辨識用欄位（體積很小）
export async function loadInboxSince(since) {
  let query = supabase
    .from('messages')
    .select('id, friend_id, sender_id, created_at')
    .order('created_at', { ascending: true });

  if (since) query = query.gte('created_at', since);

  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export async function sendTextMessage(friendId, senderId, text, replyTo) {
  const { error } = await supabase
    .from('messages')
    .insert({ friend_id: friendId, sender_id: senderId, content: text, reply_to: replyTo ?? null });

  if (error) throw error;
}

export async function sendImageMessage(friendId, senderId, file, replyTo) {
  // 同時上傳多張時檔名（例如貼上的 image.png）可能重複，加上隨機碼避免撞名
  const unique = Math.random().toString(36).slice(2, 8);
  const path = `${friendId}/${Date.now()}_${unique}_${file.name}`;

  const { error: uploadError } = await supabase.storage
    .from(BUCKET)
    .upload(path, file);
  if (uploadError) throw uploadError;

  const { error: insertError } = await supabase
    .from('messages')
    .insert({ friend_id: friendId, sender_id: senderId, image_path: path, reply_to: replyTo ?? null });
  if (insertError) throw insertError;
}

export async function downloadImageUrl(path) {
  const { data, error } = await supabase.storage.from(BUCKET).download(path);
  if (error) throw error;
  return URL.createObjectURL(data);
}

export async function markThreadRead(friendId, readerId) {
  const { error } = await supabase
    .from('read_state')
    .upsert(
      { friend_id: friendId, reader_id: readerId, last_read_at: new Date().toISOString() },
      { onConflict: 'friend_id,reader_id' }
    );
  if (error) throw error;
}

export async function getReadStates(friendId) {
  const { data, error } = await supabase
    .from('read_state')
    .select('*')
    .eq('friend_id', friendId);
  if (error) throw error;
  return data;
}

export async function getMyReadStates(readerId) {
  const { data, error } = await supabase
    .from('read_state')
    .select('*')
    .eq('reader_id', readerId);
  if (error) throw error;
  return data;
}

export async function getUnreadCount(friendId, sinceIso, excludeSenderId) {
  let query = supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('friend_id', friendId)
    .neq('sender_id', excludeSenderId);

  if (sinceIso) {
    query = query.gt('created_at', sinceIso);
  }

  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

export async function editMessage(row, newContent) {
  const { error } = await supabase
    .from('messages')
    .update({ content: newContent, edited_at: new Date().toISOString() })
    .eq('id', row.id);
  if (error) throw error;
}

export async function deleteMessage(row) {
  if (row.image_path) {
    await supabase.storage.from(BUCKET).remove([row.image_path]);
  }
  const { error } = await supabase.from('messages').delete().eq('id', row.id);
  if (error) throw error;
}

export function subscribeToThread(friendId, { onInsert, onDelete, onUpdate, onReadStateChange, onTyping, onStatus }) {
  const channel = supabase
    .channel(`messages-${friendId}`)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'messages',
        filter: `friend_id=eq.${friendId}`,
      },
      (payload) => onInsert(payload.new)
    )
    .on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'messages',
        filter: `friend_id=eq.${friendId}`,
      },
      (payload) => onUpdate?.(payload.new)
    )
    .on(
      'postgres_changes',
      {
        event: 'DELETE',
        schema: 'public',
        table: 'messages',
        filter: `friend_id=eq.${friendId}`,
      },
      (payload) => onDelete(payload.old)
    )
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'read_state',
        filter: `friend_id=eq.${friendId}`,
      },
      (payload) => onReadStateChange?.(payload.new)
    )
    .on('broadcast', { event: 'typing' }, (payload) => onTyping?.(payload.payload.senderId))
    .subscribe((status, err) => onStatus?.(status, err));

  return channel;
}

export function broadcastTyping(channel, senderId) {
  if (!channel) return;
  channel.send({ type: 'broadcast', event: 'typing', payload: { senderId } });
}

export function subscribeToOwnerInbox(onInsert, onStatus) {
  const channel = supabase
    .channel('owner-inbox')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'messages' },
      (payload) => onInsert(payload.new)
    )
    .subscribe((status, err) => onStatus?.(status, err));

  return channel;
}

export async function unsubscribeFromThread(channel) {
  if (channel) await supabase.removeChannel(channel);
}

// ---------- 頭像：名字首字 + 依名字固定的顏色 ----------

const AVATAR_COLORS = ['#5b5fc7', '#c239b3', '#0f6cbd', '#13a10e', '#ca5010', '#038387', '#986f0b', '#8764b8'];

export function avatarColor(name) {
  let hash = 0;
  for (const ch of String(name ?? '')) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function avatarInitial(name) {
  const trimmed = String(name ?? '').trim();
  return trimmed ? [...trimmed][0].toUpperCase() : '?';
}

export function setAvatar(el, name) {
  el.textContent = avatarInitial(name);
  el.style.background = avatarColor(name);
}

export function createAvatar(name, size = 'md') {
  const el = document.createElement('span');
  el.className = `avatar avatar-${size}`;
  setAvatar(el, name);
  return el;
}

export function quoteSnippet(row) {
  if (!row) return '';
  if (row.content) return row.content;
  if (row.image_path) return '📷 圖片';
  return '';
}

const URL_REGEX = /(https?:\/\/[^\s]+)/g;

function appendTextWithLinks(container, text) {
  let lastIndex = 0;
  let match;
  URL_REGEX.lastIndex = 0;

  while ((match = URL_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }

    const a = document.createElement('a');
    a.href = match[0];
    a.textContent = match[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'msg-link';
    container.appendChild(a);

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function formatMessageTime(row) {
  const base = new Date(row.created_at).toLocaleString('zh-TW', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return row.edited_at ? `${base}（已編輯）` : base;
}

function autoGrowTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
}

function startEditing(textEl, timeEl, row) {
  const original = row.content;
  const textarea = document.createElement('textarea');
  textarea.className = 'edit-textarea';
  textarea.value = original;
  textEl.replaceWith(textarea);
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  autoGrowTextarea(textarea);
  textarea.addEventListener('input', () => autoGrowTextarea(textarea));

  let done = false;

  async function finish(save) {
    if (done) return;
    done = true;

    const newValue = textarea.value.trim();
    if (save && newValue && newValue !== original) {
      try {
        await editMessage(row, newValue);
        row.content = newValue;
        row.edited_at = new Date().toISOString();
        timeEl.textContent = formatMessageTime(row);
      } catch (err) {
        alert('編輯失敗：' + err.message);
      }
    }

    const restored = document.createElement('div');
    restored.className = 'msg-text';
    appendTextWithLinks(restored, row.content);
    textarea.replaceWith(restored);
  }

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      finish(false);
    }
  });
  textarea.addEventListener('blur', () => finish(true));
}

export async function renderMessageNode(row, currentUserId, isOwner, { repliedRow, onReply, senderName } = {}) {
  const isMine = row.sender_id === currentUserId;
  const rowEl = document.createElement('div');
  rowEl.className = 'msg-row' + (isMine ? ' mine' : '');
  rowEl.dataset.messageId = row.id;

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  // 泡泡最上面一行：對方的名字 + 時間（自己的訊息只有時間）
  const time = document.createElement('time');
  time.textContent = formatMessageTime(row);

  const header = document.createElement('div');
  header.className = 'msg-header';
  if (!isMine && senderName) {
    const sender = document.createElement('span');
    sender.className = 'msg-sender';
    sender.textContent = senderName;
    header.appendChild(sender);
  }
  header.appendChild(time);
  bubble.appendChild(header);

  if (row.reply_to) {
    const quote = document.createElement('div');
    quote.className = 'quote-block';
    quote.textContent = repliedRow ? quoteSnippet(repliedRow) : '原訊息已刪除';
    quote.addEventListener('click', () => {
      const target = document.querySelector(`[data-message-id="${row.reply_to}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    bubble.appendChild(quote);
  }

  let textEl = null;
  if (row.content) {
    textEl = document.createElement('div');
    textEl.className = 'msg-text';
    appendTextWithLinks(textEl, row.content);
    bubble.appendChild(textEl);
  }

  if (row.image_path) {
    const img = document.createElement('img');
    img.alt = '圖片';
    bubble.appendChild(img);
    downloadImageUrl(row.image_path)
      .then((url) => {
        img.src = url;
      })
      .catch(() => {
        img.alt = '圖片載入失敗';
      });
  }

  const toolbar = document.createElement('div');
  toolbar.className = 'msg-toolbar';

  const replyBtn = document.createElement('button');
  replyBtn.className = 'reply-btn';
  replyBtn.type = 'button';
  replyBtn.title = '回覆';
  replyBtn.textContent = '↩';
  replyBtn.addEventListener('click', () => onReply?.(row));
  toolbar.appendChild(replyBtn);

  if (textEl && row.sender_id === currentUserId) {
    const editBtn = document.createElement('button');
    editBtn.className = 'edit-btn';
    editBtn.type = 'button';
    editBtn.title = '編輯';
    editBtn.textContent = '✎';
    editBtn.addEventListener('click', () => {
      const currentTextEl = bubble.querySelector('.msg-text');
      if (currentTextEl) startEditing(currentTextEl, time, row);
    });
    toolbar.appendChild(editBtn);
  }

  if (row.sender_id === currentUserId || isOwner) {
    const delBtn = document.createElement('button');
    delBtn.className = 'delete-btn';
    delBtn.type = 'button';
    delBtn.title = '刪除訊息';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async () => {
      if (!confirm('確定要刪除這則訊息嗎？')) return;
      try {
        await deleteMessage(row);
      } catch (err) {
        alert('刪除失敗：' + err.message);
      }
    });
    toolbar.appendChild(delBtn);
  }

  bubble.appendChild(toolbar);

  if (row.sender_id === currentUserId) {
    const receipt = document.createElement('div');
    receipt.className = 'read-receipt';
    bubble.appendChild(receipt);
  }

  if (!isMine && senderName) rowEl.appendChild(createAvatar(senderName, 'msg'));
  rowEl.appendChild(bubble);
  return rowEl;
}
