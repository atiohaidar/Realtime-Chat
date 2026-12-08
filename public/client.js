// ==================== State Management ====================
const STORAGE_KEY = 'notebook-chat-profile';
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_INK_COLOR = '#1a1a7a';

function sanitizeColor(color, fallback = DEFAULT_INK_COLOR) {
    if (typeof color === 'string' && HEX_COLOR_REGEX.test(color.trim())) {
        return color.trim().toLowerCase();
    }
    return fallback;
}

/**
 * Generates an RFC 9562 time-ordered UUIDv7 in the browser.
 * Ensures collision-free, monotonically sortable IDs for cursor pagination & idempotent ACKs.
 */
function generateUUIDv7(now = Date.now()) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);

    const timeBig = BigInt(now);
    bytes[0] = Number((timeBig >> 40n) & 0xffn);
    bytes[1] = Number((timeBig >> 32n) & 0xffn);
    bytes[2] = Number((timeBig >> 24n) & 0xffn);
    bytes[3] = Number((timeBig >> 16n) & 0xffn);
    bytes[4] = Number((timeBig >> 8n) & 0xffn);
    bytes[5] = Number(timeBig & 0xffn);

    // Version 7
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    // Variant 10xx
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let profile = {
    userId: crypto.randomUUID(),
    username: 'Murid Baru',
    color: DEFAULT_INK_COLOR
};

let ws = null;
let reconnectAttempts = 0;
let reconnectTimer = null;
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;

// Zero-wakeup heartbeat state (paired with DO setWebSocketAutoResponse('ping', 'pong'))
let heartbeatInterval = null;
let pongTimeout = null;
const HEARTBEAT_INTERVAL_MS = 25000;
const PONG_TIMEOUT_MS = 8000;

// Dynamic Room Support
const urlParams = new URLSearchParams(window.location.search);
const rawRoom = urlParams.get('room') || 'general';
const roomId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawRoom) ? rawRoom : 'general';

// Authoritative online users roster (kept synced on online_users, join, leave, profile_updated)
const onlineUsers = new Map();

// Deduplication & Idempotent Outbox Queue
const renderedMessageIds = new Set();
const pendingOutbox = new Map(); // id -> { id, content, metadata, timestamp, ackTimer }
const ACK_TIMEOUT_MS = 8000;

let typingUsers = new Map(); // userId -> username
let typingTimeout = null;
let isTyping = false;
let lastTypingBroadcast = 0;
const TYPING_THROTTLE_MS = 2000;

// Unread & Notification State
let unreadCount = 0;
let isWindowFocused = document.hasFocus ? document.hasFocus() : true;
const originalTitle = document.title;

// ==================== Sound Notification ====================
let audioCtx = null;

window.getAudioContext = function () {
    if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
    }
    return audioCtx;
};

function getAudioContext() {
    return window.getAudioContext();
}

function createBeepSound(frequency = 800, duration = 150, volume = 0.3) {
    try {
        const ctx = getAudioContext();
        const oscillator = ctx.createOscillator();
        const gainNode = ctx.createGain();

        oscillator.connect(gainNode);
        gainNode.connect(ctx.destination);

        oscillator.frequency.value = frequency;
        oscillator.type = 'sine';
        gainNode.gain.setValueAtTime(volume, ctx.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + duration / 1000);

        oscillator.start(ctx.currentTime);
        oscillator.stop(ctx.currentTime + duration / 1000);
    } catch (e) {
        console.warn('Audio playback failed:', e);
    }
}

window.createBeepSound = createBeepSound;

function playMessageSound() {
    if (!isWindowFocused) {
        createBeepSound(600, 100, 0.2);
        setTimeout(() => createBeepSound(800, 100, 0.2), 120);
    }
}

function playJoinSound() {
    createBeepSound(500, 80, 0.15);
    setTimeout(() => createBeepSound(700, 80, 0.15), 100);
}

function playLeaveSound() {
    createBeepSound(700, 80, 0.15);
    setTimeout(() => createBeepSound(500, 80, 0.15), 100);
}

// ==================== Unread Indicator ====================
function updateUnreadIndicator() {
    document.title = unreadCount > 0 ? `(${unreadCount}) ${originalTitle}` : originalTitle;
}

function incrementUnread() {
    if (!isWindowFocused) {
        unreadCount++;
        updateUnreadIndicator();
    }
}

function clearUnread() {
    unreadCount = 0;
    updateUnreadIndicator();
}

window.addEventListener('focus', () => {
    isWindowFocused = true;
    clearUnread();
});

window.addEventListener('blur', () => {
    isWindowFocused = false;
});

// ==================== DOM Elements ====================
const messagesContainer = document.getElementById('messagesContainer');
const messageInput = document.getElementById('messageInput');
const sendBtn = document.getElementById('sendBtn');
const settingsBtn = document.getElementById('settingsBtn');
const settingsModal = document.getElementById('settingsModal');
const cancelBtn = document.getElementById('cancelBtn');
const saveBtn = document.getElementById('saveBtn');
const usernameInput = document.getElementById('usernameInput');
const colorPicker = document.getElementById('colorPicker');
const colorBlobs = document.querySelectorAll('.paint-blob');
const statusBadge = document.getElementById('statusBadge');
const clearBtn = document.getElementById('clearBtn');
const onlineCountBtn = document.getElementById('onlineCountBtn');
const onlineListPopover = document.getElementById('onlineListPopover');
const onlineUserList = document.getElementById('onlineUserList');
const onlineCountText = document.getElementById('onlineCountText');

// ==================== Profile Management ====================
function loadProfile() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            profile = {
                userId:
                    typeof parsed.userId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(parsed.userId)
                        ? parsed.userId
                        : profile.userId,
                username:
                    typeof parsed.username === 'string' && parsed.username.trim()
                        ? parsed.username.trim().slice(0, 24)
                        : profile.username,
                color: sanitizeColor(parsed.color, DEFAULT_INK_COLOR)
            };
        } catch (e) {
            console.error('Failed to load profile:', e);
        }
    }
    saveProfile();
    updateColorSelection(profile.color);
    // Allow composing immediately (offline outbox queues messages during brief reconnects)
    sendBtn.disabled = false;
}

function saveProfile() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
}

function updateColorSelection(color) {
    const safeColor = sanitizeColor(color);
    colorPicker.value = safeColor;
    colorBlobs.forEach((blob) => {
        blob.classList.toggle('active', sanitizeColor(blob.dataset.color, '') === safeColor);
    });
}

// ==================== Zero-Wakeup Heartbeat ====================
function startHeartbeat() {
    stopHeartbeat();
    heartbeatInterval = setInterval(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send('ping');
            clearTimeout(pongTimeout);
            pongTimeout = setTimeout(() => {
                console.warn('WebSocket pong timeout — recycling stale connection');
                if (ws) {
                    try {
                        ws.close();
                    } catch {}
                }
            }, PONG_TIMEOUT_MS);
        } catch (e) {
            console.warn('Heartbeat send failed:', e);
        }
    }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
    if (pongTimeout) {
        clearTimeout(pongTimeout);
        pongTimeout = null;
    }
}

// ==================== WebSocket Connection & Exponential Backoff ====================
let hasLoadedInitialHistory = false;

function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    updateStatus('connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws?room=${encodeURIComponent(roomId)}&userId=${encodeURIComponent(profile.userId)}`;

    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.onopen = () => {
        if (ws !== socket) return;
        updateStatus('connected');
        reconnectAttempts = 0;
        sendBtn.disabled = false;

        socket.send(
            JSON.stringify({
                type: 'identify',
                userId: profile.userId,
                username: profile.username,
                color: profile.color
            })
        );

        startHeartbeat();

        // Sync message history (initial load or gap-reconciliation after reconnect)
        loadHistory(false, hasLoadedInitialHistory);

        // Flush any queued messages from idempotent outbox
        flushOutbox();
    };

    socket.onmessage = (event) => {
        if (event.data === 'pong') {
            if (pongTimeout) {
                clearTimeout(pongTimeout);
                pongTimeout = null;
            }
            return;
        }

        try {
            const data = JSON.parse(event.data);
            handleMessage(data);
        } catch (e) {
            console.error('Failed to parse message:', e);
        }
    };

    socket.onclose = () => {
        if (ws !== socket) return;
        stopHeartbeat();
        ws = null;
        updateStatus('disconnected');
        scheduleReconnect();
    };

    socket.onerror = (error) => {
        console.error('WebSocket error:', error);
    };
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    const expDelay = Math.min(
        BASE_RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts),
        MAX_RECONNECT_DELAY_MS
    );
    const jitter = Math.floor(Math.random() * 400);
    const delay = expDelay + jitter;
    reconnectAttempts++;

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
    }, delay);
}

// Instant recovery on network restore or tab wake-up
window.addEventListener('online', () => {
    reconnectAttempts = 0;
    connect();
});

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!ws || ws.readyState === WebSocket.CLOSED)) {
        reconnectAttempts = 0;
        connect();
    }
});

statusBadge.addEventListener('click', () => {
    if (!ws || ws.readyState === WebSocket.CLOSED) {
        reconnectAttempts = 0;
        connect();
    }
});

function updateStatus(status) {
    statusBadge.className = 'status-badge';
    statusBadge.style.color = '';
    statusBadge.style.borderColor = '';
    statusBadge.style.cursor = 'default';
    statusBadge.title = '';

    switch (status) {
        case 'connected':
            statusBadge.classList.add('connected');
            statusBadge.textContent = 'Terhubung';
            break;
        case 'connecting':
            statusBadge.textContent = 'Menghubungkan...';
            break;
        case 'disconnected':
            statusBadge.style.color = '#888';
            statusBadge.style.borderColor = '#888';
            statusBadge.style.cursor = 'pointer';
            statusBadge.title = 'Klik untuk sambung ulang sekarang';
            statusBadge.textContent = 'Terputus (Reconnect...)';
            break;
        case 'error':
            statusBadge.style.color = '#c92a2a';
            statusBadge.style.borderColor = '#c92a2a';
            statusBadge.style.cursor = 'pointer';
            statusBadge.textContent = 'Error';
            break;
    }
}

// ==================== Message History (UUIDv7 Cursor Pagination) ====================
let oldestMessageCursor = null;
let isLoadingHistory = false;
let hasMoreHistory = true;
const HISTORY_PAGE_SIZE = 30;

async function loadHistory(loadOlder = false, reconcileOnly = false) {
    if (isLoadingHistory || (!hasMoreHistory && loadOlder)) return;
    isLoadingHistory = true;

    let loadingIndicator = null;
    try {
        let url = `/api/messages?room=${encodeURIComponent(roomId)}&limit=${HISTORY_PAGE_SIZE}`;
        if (loadOlder && oldestMessageCursor) {
            url += `&before=${encodeURIComponent(oldestMessageCursor)}`;
        }

        if (!loadOlder && !reconcileOnly && messagesContainer.querySelector('.system-message')) {
            messagesContainer.innerHTML = '';
        }

        if (loadOlder) {
            loadingIndicator = document.createElement('div');
            loadingIndicator.className = 'loading-history';
            loadingIndicator.textContent = 'Memuat pesan lama...';
            loadingIndicator.style.cssText =
                'text-align:center;padding:0.5rem;color:#888;font-style:italic;';
            messagesContainer.prepend(loadingIndicator);
        }

        const response = await fetch(url, { cache: 'no-store' });
        const data = await response.json();

        if (loadingIndicator) {
            loadingIndicator.remove();
            loadingIndicator = null;
        }

        if (Array.isArray(data.messages) && data.messages.length > 0) {
            if (!reconcileOnly && data.messages.length < HISTORY_PAGE_SIZE) {
                hasMoreHistory = false;
            }

            const prevScrollHeight = messagesContainer.scrollHeight;

            if (!loadOlder && !reconcileOnly) {
                // Keep any optimistic pending outbox bubbles while loading initial history
                const pendingEls = Array.from(
                    messagesContainer.querySelectorAll('.message-row[data-status="sending"]')
                );
                messagesContainer.innerHTML = '';
                renderedMessageIds.clear();
                pendingEls.forEach((el) => {
                    if (el.dataset.msgId) renderedMessageIds.add(el.dataset.msgId);
                });

                data.messages.forEach((msg, index) => {
                    const msgId = msg.id || `${msg.user_id}-${msg.timestamp || msg.created_at}`;
                    if (renderedMessageIds.has(msgId)) return;
                    renderedMessageIds.add(msgId);

                    const ts =
                        typeof msg.timestamp === 'number'
                            ? msg.timestamp
                            : new Date(msg.created_at).getTime();

                    const msgEl = createMessageElement({
                        id: msgId,
                        type: 'message',
                        userId: msg.user_id,
                        username: msg.username,
                        color: msg.color,
                        content: msg.content,
                        timestamp: ts,
                        metadata: msg.metadata,
                        deliveryStatus: msg.user_id === profile.userId ? 'delivered' : undefined
                    });
                    messagesContainer.appendChild(msgEl);

                    if (index === 0 || (msg.id && (!oldestMessageCursor || msg.id < oldestMessageCursor))) {
                        oldestMessageCursor = msg.id || String(ts);
                    }
                });

                pendingEls.forEach((el) => messagesContainer.appendChild(el));
                hasLoadedInitialHistory = true;
                scrollToBottom();
            } else if (reconcileOnly) {
                // Reconnect reconciliation: append only messages missed while offline
                let appendedAny = false;
                data.messages.forEach((msg) => {
                    const msgId = msg.id || `${msg.user_id}-${msg.timestamp || msg.created_at}`;
                    if (renderedMessageIds.has(msgId)) {
                        // If it was an optimistic message that made it to SQLite, mark delivered!
                        markMessageDelivered(msgId);
                        return;
                    }
                    renderedMessageIds.add(msgId);
                    const ts =
                        typeof msg.timestamp === 'number'
                            ? msg.timestamp
                            : new Date(msg.created_at).getTime();

                    const placeholder = messagesContainer.querySelector('.system-message');
                    if (placeholder) placeholder.remove();

                    renderMessage(
                        {
                            id: msgId,
                            type: 'message',
                            userId: msg.user_id,
                            username: msg.username,
                            color: msg.color,
                            content: msg.content,
                            timestamp: ts,
                            metadata: msg.metadata,
                            deliveryStatus: msg.user_id === profile.userId ? 'delivered' : undefined
                        },
                        true
                    );
                    appendedAny = true;
                });
                if (appendedAny) scrollToBottom();
            } else {
                // Prepending older history page
                const fragment = document.createDocumentFragment();
                data.messages.forEach((msg, index) => {
                    const msgId = msg.id || `${msg.user_id}-${msg.timestamp || msg.created_at}`;
                    if (!renderedMessageIds.has(msgId)) {
                        renderedMessageIds.add(msgId);
                        const ts =
                            typeof msg.timestamp === 'number'
                                ? msg.timestamp
                                : new Date(msg.created_at).getTime();
                        const msgEl = createMessageElement({
                            id: msgId,
                            type: 'message',
                            userId: msg.user_id,
                            username: msg.username,
                            color: msg.color,
                            content: msg.content,
                            timestamp: ts,
                            metadata: msg.metadata,
                            deliveryStatus: msg.user_id === profile.userId ? 'delivered' : undefined
                        });
                        fragment.appendChild(msgEl);
                    }
                    if (index === 0 || (msg.id && (!oldestMessageCursor || msg.id < oldestMessageCursor))) {
                        oldestMessageCursor = msg.id || String(msg.timestamp);
                    }
                });

                messagesContainer.prepend(fragment);
                messagesContainer.scrollTop = messagesContainer.scrollHeight - prevScrollHeight;
            }
        } else if (!loadOlder && !reconcileOnly) {
            hasMoreHistory = false;
            hasLoadedInitialHistory = true;
            if (messagesContainer.children.length === 0) {
                renderEmptyPlaceholder();
            }
        } else if (loadOlder) {
            hasMoreHistory = false;
        }
    } catch (e) {
        console.error('Failed to load history:', e);
        if (loadingIndicator) loadingIndicator.remove();
    } finally {
        isLoadingHistory = false;
    }
}

function renderEmptyPlaceholder() {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'system-message';
    emptyEl.style.cssText = 'text-align: center; color: #888; margin-top: 2rem;';
    const em = document.createElement('em');
    em.textContent = '(Halaman masih kosong... ayo tulis sesuatu!)';
    emptyEl.appendChild(em);
    messagesContainer.appendChild(emptyEl);
}

messagesContainer.addEventListener('scroll', () => {
    if (messagesContainer.scrollTop <= 50 && hasMoreHistory && !isLoadingHistory) {
        loadHistory(true, false);
    }
});

// ==================== XSS-Safe DOM Builders ====================
function createMessageElement(data) {
    const isOwn = data.userId === profile.userId;
    const time = new Date(data.timestamp || Date.now()).toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit'
    });
    const safeUsername = (typeof data.username === 'string' && data.username.trim()) || 'Anonymous';
    const initial = safeUsername.charAt(0).toUpperCase();
    const inkColor = sanitizeColor(data.color, isOwn ? profile.color : '#333333');

    const messageEl = document.createElement('div');
    messageEl.className = `message-row ${isOwn ? 'own' : ''}`;
    if (data.id) {
        messageEl.dataset.msgId = data.id;
    }
    if (data.deliveryStatus) {
        messageEl.dataset.status = data.deliveryStatus;
    }

    // Avatar Doodle (DOM properties only — immune to style attribute XSS)
    const avatarEl = document.createElement('div');
    avatarEl.className = 'avatar-doodle';
    avatarEl.style.backgroundColor = inkColor;
    avatarEl.textContent = initial;

    // Message Bubble
    const bubbleEl = document.createElement('div');
    bubbleEl.className = 'message-bubble';
    const action = data.metadata && data.metadata.action;
    if (action === 'join_call') {
        bubbleEl.classList.add('call-invite');
        bubbleEl.style.cursor = 'pointer';
    } else if (action === 'join_audio_call') {
        bubbleEl.classList.add('audio-call-invite');
        bubbleEl.style.cursor = 'pointer';
    }

    if (!isOwn) {
        const senderEl = document.createElement('span');
        senderEl.className = 'sender-name';
        senderEl.style.color = inkColor;
        senderEl.textContent = safeUsername;
        bubbleEl.appendChild(senderEl);
    }

    const textEl = document.createElement('div');
    textEl.className = 'message-text';
    textEl.style.color = inkColor;
    textEl.appendChild(document.createTextNode(String(data.content || '')));

    const timeEl = document.createElement('span');
    timeEl.className = 'timestamp';
    timeEl.textContent = time;
    textEl.appendChild(timeEl);

    if (isOwn) {
        const statusEl = document.createElement('span');
        statusEl.className = 'msg-status';
        applyStatusBadge(statusEl, data.deliveryStatus || 'delivered', data.id);
        textEl.appendChild(statusEl);
    }

    bubbleEl.appendChild(textEl);
    messageEl.appendChild(avatarEl);
    messageEl.appendChild(bubbleEl);

    // Call invite click handlers
    if (action === 'join_call' && !isOwn) {
        bubbleEl.addEventListener('click', () => {
            if (window.VideoCall) {
                window.VideoCall.joinVideoCall(data.userId, safeUsername);
            }
        });
    } else if (action === 'join_audio_call' && !isOwn) {
        bubbleEl.addEventListener('click', () => {
            if (window.AudioCall) {
                window.AudioCall.joinAudioCall(data.userId, safeUsername);
            }
        });
    }

    return messageEl;
}

function applyStatusBadge(statusEl, status, msgId) {
    statusEl.className = `msg-status ${status}`;
    statusEl.onclick = null;

    if (status === 'sending') {
        statusEl.textContent = '⏳';
        statusEl.title = 'Mengirim...';
    } else if (status === 'failed') {
        statusEl.textContent = '↻ Gagal (klik ulang)';
        statusEl.title = 'Klik untuk kirim ulang';
        if (msgId) {
            statusEl.onclick = (e) => {
                e.stopPropagation();
                retryOutboxMessage(msgId);
            };
        }
    } else {
        statusEl.textContent = '✓';
        statusEl.title = 'Terkirim';
    }
}

function updateMessageDeliveryUI(msgId, status, errorHint) {
    if (!msgId) return;
    const row = messagesContainer.querySelector(`.message-row[data-msg-id="${CSS.escape(msgId)}"]`);
    if (!row) return;
    row.dataset.status = status;
    const statusEl = row.querySelector('.msg-status');
    if (statusEl) {
        applyStatusBadge(statusEl, status, msgId);
        if (errorHint) statusEl.title = errorHint;
    }
}

function markMessageDelivered(msgId) {
    const entry = pendingOutbox.get(msgId);
    if (entry) {
        if (entry.ackTimer) clearTimeout(entry.ackTimer);
        pendingOutbox.delete(msgId);
    }
    updateMessageDeliveryUI(msgId, 'delivered');
}

// ==================== Idempotent Outbox & Sending ====================
function enqueueAndSend(content, metadata) {
    const msgId = generateUUIDv7();
    const now = Date.now();

    const placeholder = messagesContainer.querySelector('.system-message');
    if (placeholder) placeholder.remove();

    renderedMessageIds.add(msgId);
    renderMessage({
        id: msgId,
        type: 'message',
        userId: profile.userId,
        username: profile.username,
        color: profile.color,
        content,
        metadata,
        timestamp: now,
        deliveryStatus: 'sending'
    });

    const entry = { id: msgId, content, metadata, timestamp: now, ackTimer: null };
    pendingOutbox.set(msgId, entry);
    transmitOutboxEntry(entry);
}

function transmitOutboxEntry(entry) {
    if (entry.ackTimer) clearTimeout(entry.ackTimer);

    if (ws && ws.readyState === WebSocket.OPEN) {
        updateMessageDeliveryUI(entry.id, 'sending');
        ws.send(
            JSON.stringify({
                type: 'message',
                id: entry.id,
                content: entry.content,
                metadata: entry.metadata
            })
        );

        entry.ackTimer = setTimeout(() => {
            if (pendingOutbox.has(entry.id)) {
                updateMessageDeliveryUI(
                    entry.id,
                    'failed',
                    'Belum ada konfirmasi server — klik untuk coba lagi'
                );
            }
        }, ACK_TIMEOUT_MS);
    } else {
        // Offline / reconnecting: keep queued; flushOutbox() will send automatically on open
        entry.ackTimer = setTimeout(() => {
            if (pendingOutbox.has(entry.id) && (!ws || ws.readyState !== WebSocket.OPEN)) {
                updateMessageDeliveryUI(
                    entry.id,
                    'failed',
                    'Koneksi terputus — otomatis dikirim saat online atau klik ulang'
                );
            }
        }, ACK_TIMEOUT_MS);
    }
}

function retryOutboxMessage(msgId) {
    const entry = pendingOutbox.get(msgId);
    if (!entry) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        connect();
    }
    transmitOutboxEntry(entry);
}

function flushOutbox() {
    for (const entry of pendingOutbox.values()) {
        transmitOutboxEntry(entry);
    }
}

// ==================== Incoming WebSocket Message Handler ====================
function handleMessage(data) {
    const placeholder = messagesContainer.querySelector('.system-message');
    if (placeholder && data.type === 'message') {
        placeholder.remove();
    }

    switch (data.type) {
        case 'message': {
            if (data.id && renderedMessageIds.has(data.id)) {
                return;
            }
            if (data.id) {
                renderedMessageIds.add(data.id);
            }
            renderMessage(data);
            if (data.userId !== profile.userId) {
                playMessageSound();
                incrementUnread();
            }
            break;
        }

        case 'ack': {
            if (data.id) {
                markMessageDelivered(data.id);
            }
            break;
        }

        case 'error': {
            if (data.id) {
                const entry = pendingOutbox.get(data.id);
                if (entry && entry.ackTimer) clearTimeout(entry.ackTimer);
                // If rate-limited or rejected, keep entry retryable on click
                updateMessageDeliveryUI(data.id, 'failed', data.content || 'Gagal mengirim pesan');
            }
            if (data.content) {
                renderSystemMessage(`⚠️ ${data.content}`);
            }
            break;
        }

        case 'typing': {
            if (data.userId && data.userId !== profile.userId) {
                typingUsers.set(data.userId, data.username || 'Seseorang');
                updateTypingIndicator();
            }
            break;
        }

        case 'stop_typing': {
            if (data.userId && data.userId !== profile.userId) {
                typingUsers.delete(data.userId);
                updateTypingIndicator();
            }
            break;
        }

        case 'join': {
            if (data.userId) {
                onlineUsers.set(data.userId, {
                    userId: data.userId,
                    username: data.username || 'Anonymous',
                    color: sanitizeColor(data.color)
                });
                renderOnlineList();
            }
            if (data.userId !== profile.userId) {
                renderSystemMessage(`👋 ${data.username} bergabung ke chat`);
                playJoinSound();
            }
            break;
        }

        case 'leave': {
            if (data.userId) {
                onlineUsers.delete(data.userId);
                typingUsers.delete(data.userId);
                updateTypingIndicator();
                renderOnlineList();
            }
            if (data.userId !== profile.userId) {
                renderSystemMessage(`👋 ${data.username} meninggalkan chat`);
                playLeaveSound();
            }
            break;
        }

        case 'profile_updated': {
            if (data.userId) {
                onlineUsers.set(data.userId, {
                    userId: data.userId,
                    username: data.username || 'Anonymous',
                    color: sanitizeColor(data.color)
                });
                if (typingUsers.has(data.userId)) {
                    typingUsers.set(data.userId, data.username || 'Anonymous');
                    updateTypingIndicator();
                }
                renderOnlineList();
            }
            if (data.content) {
                renderSystemMessage(`✏️ ${data.content}`);
            }
            break;
        }

        case 'online_users': {
            onlineUsers.clear();
            if (Array.isArray(data.users)) {
                data.users.forEach((u) => {
                    if (u && u.userId) {
                        onlineUsers.set(u.userId, {
                            userId: u.userId,
                            username: u.username || 'Anonymous',
                            color: sanitizeColor(u.color)
                        });
                    }
                });
            }
            renderOnlineList();
            break;
        }

        case 'clear': {
            messagesContainer.innerHTML = '';
            renderedMessageIds.clear();
            oldestMessageCursor = null;
            hasMoreHistory = false;
            renderSystemMessage('Halaman telah dihapus bersih');
            break;
        }

        case 'signal': {
            try {
                const signalContent =
                    typeof data.content === 'string' ? JSON.parse(data.content) : data.content;

                if (
                    signalContent &&
                    ((signalContent.type && signalContent.type.startsWith('audio-')) ||
                        signalContent.channel === 'audio' ||
                        (signalContent.type === 'screen-share-status' &&
                            signalContent.mode === 'audio'))
                ) {
                    if (window.AudioCall) {
                        window.AudioCall.handleAudioSignal(data);
                    }
                } else if (window.VideoCall) {
                    window.VideoCall.handleVideoSignal(data);
                }
            } catch (e) {
                if (window.VideoCall) {
                    window.VideoCall.handleVideoSignal(data);
                }
            }
            break;
        }
    }
}

function renderOnlineList() {
    const users = Array.from(onlineUsers.values());
    onlineCountText.textContent = `${users.length} Online`;
    onlineUserList.innerHTML = '';

    users.forEach((user) => {
        const safeColor = sanitizeColor(user.color, '#15803d');
        const userEl = document.createElement('div');
        userEl.className = 'online-user-item';

        const dotEl = document.createElement('div');
        dotEl.className = 'online-dot';
        dotEl.style.backgroundColor = safeColor;

        const nameEl = document.createElement('span');
        nameEl.className = 'online-user-name';
        nameEl.style.color = safeColor;
        nameEl.textContent = `${user.username}${user.userId === profile.userId ? ' (Kamu)' : ''}`;

        userEl.appendChild(dotEl);
        userEl.appendChild(nameEl);
        onlineUserList.appendChild(userEl);
    });
}

// Toggle online list popover
onlineCountBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onlineListPopover.classList.toggle('active');
});

document.addEventListener('click', () => {
    onlineListPopover.classList.remove('active');
});

onlineListPopover.addEventListener('click', (e) => {
    e.stopPropagation();
});

function renderMessage(data, shouldScroll = true) {
    const messageEl = createMessageElement(data);
    const typingInd = document.getElementById('typingIndicator');
    if (typingInd) {
        messagesContainer.insertBefore(messageEl, typingInd);
    } else {
        messagesContainer.appendChild(messageEl);
    }
    if (shouldScroll) scrollToBottom();
}

function renderSystemMessage(content) {
    const messageEl = document.createElement('div');
    messageEl.className = 'system-message-row';
    messageEl.style.textAlign = 'center';
    messageEl.style.color = '#888';
    messageEl.style.margin = '1rem 0';
    messageEl.style.fontStyle = 'italic';

    const span = document.createElement('span');
    span.textContent = content;
    messageEl.appendChild(span);

    const typingInd = document.getElementById('typingIndicator');
    if (typingInd) {
        messagesContainer.insertBefore(messageEl, typingInd);
    } else {
        messagesContainer.appendChild(messageEl);
    }
    scrollToBottom();
}

function updateTypingIndicator() {
    let ind = document.getElementById('typingIndicator');
    if (typingUsers.size > 0) {
        if (!ind) {
            ind = document.createElement('div');
            ind.id = 'typingIndicator';
            ind.className = 'typing-indicator';
            ind.style.fontSize = '0.9rem';
            ind.style.color = '#888';
            ind.style.fontStyle = 'italic';
            ind.style.padding = '0.5rem 0';
            messagesContainer.appendChild(ind);
        }
        const users = Array.from(typingUsers.values());
        ind.textContent =
            users.length > 1
                ? `${users[0]} dan ${users.length - 1} lainnya sedang menulis...`
                : `${users[0]} sedang menulis...`;
        scrollToBottom();
    } else if (ind) {
        ind.remove();
    }
}

function sendMessage() {
    const content = messageInput.value.trim();
    if (!content) return;

    enqueueAndSend(content);

    if (isTyping) {
        isTyping = false;
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'stop_typing' }));
        }
    }
    messageInput.value = '';
}

// ==================== Utilities ====================
let scrollPending = false;
function scrollToBottom() {
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(() => {
        messagesContainer.scrollTop = messagesContainer.scrollHeight;
        scrollPending = false;
    });
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ==================== Event Listeners ====================
sendBtn.addEventListener('click', sendMessage);

messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
    }
});

messageInput.addEventListener('input', () => {
    const now = Date.now();

    if (
        !isTyping &&
        ws &&
        ws.readyState === WebSocket.OPEN &&
        now - lastTypingBroadcast > TYPING_THROTTLE_MS
    ) {
        isTyping = true;
        lastTypingBroadcast = now;
        ws.send(JSON.stringify({ type: 'typing' }));
    }

    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
        if (isTyping && ws && ws.readyState === WebSocket.OPEN) {
            isTyping = false;
            ws.send(JSON.stringify({ type: 'stop_typing' }));
        }
    }, 3000);
});

settingsBtn.addEventListener('click', () => {
    usernameInput.value = profile.username;
    updateColorSelection(profile.color);
    settingsModal.classList.add('active');
});

[cancelBtn, settingsModal].forEach((el) => {
    el.addEventListener('click', (e) => {
        if (e.target === el) settingsModal.classList.remove('active');
    });
});

colorBlobs.forEach((blob) => {
    blob.addEventListener('click', () => {
        updateColorSelection(blob.dataset.color);
    });
});

saveBtn.addEventListener('click', () => {
    const newUsername = usernameInput.value.trim().slice(0, 24) || 'Murid';
    const newColor = sanitizeColor(colorPicker.value);

    profile.username = newUsername;
    profile.color = newColor;
    saveProfile();

    // Update local online roster immediately
    onlineUsers.set(profile.userId, {
        userId: profile.userId,
        username: profile.username,
        color: profile.color
    });
    renderOnlineList();

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
            JSON.stringify({
                type: 'update_profile',
                username: profile.username,
                color: profile.color
            })
        );
    }

    settingsModal.classList.remove('active');
});

clearBtn.addEventListener('click', async () => {
    if (confirm('Robek halaman ini (hapus semua chat)?')) {
        try {
            const res = await fetch(`/api/messages?room=${encodeURIComponent(roomId)}`, {
                method: 'DELETE',
                headers: {
                    'X-Confirm-Clear': 'true'
                }
            });
            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                renderSystemMessage(`⚠️ Gagal menghapus halaman: ${errData.error || res.status}`);
            }
        } catch (e) {
            console.error('Failed to clear:', e);
        }
    }
});

// ==================== Export Chat Module ====================
window.Chat = {
    getWebSocket: () => ws,
    getProfile: () => profile,
    renderSystemMessage,
    escapeHtml,
    sendVideoCallInvite: () => {
        enqueueAndSend('📞 [KLIK DI SINI UNTUK VIDEO CALL]', { action: 'join_call' });
    },
    sendAudioCallInvite: () => {
        enqueueAndSend('📞 [KLIK UNTUK TELEPON SUARA]', { action: 'join_audio_call' });
    }
};

// ==================== Initialization ====================
loadProfile();
connect();
