import { DurableObject } from 'cloudflare:workers';

export interface OnlineUser {
    userId: string;
    username: string;
    color: string;
}

export interface StoredMessage {
    id: string;
    user_id: string;
    username: string;
    color: string;
    content: string;
    metadata?: Record<string, unknown>;
    timestamp: number;
    created_at: string;
}

interface OutboundPacket {
    type:
        | 'message'
        | 'ack'
        | 'error'
        | 'join'
        | 'leave'
        | 'profile_updated'
        | 'typing'
        | 'stop_typing'
        | 'online_users'
        | 'signal'
        | 'clear';
    id?: string;
    userId?: string;
    username?: string;
    oldUsername?: string;
    color?: string;
    content?: string;
    timestamp: number;
    users?: OnlineUser[];
    to?: string;
    metadata?: Record<string, unknown>;
    code?: string;
    identified?: boolean;
}

interface SessionData {
    userId: string;
    username: string;
    color: string;
    identified: boolean;
    lastTypingBroadcast?: number;
    // Hibernation-safe token bucket state (~35 bytes in socket attachment)
    rateTokens?: number;
    rateLastRefill?: number;
}

export interface ChatEnv {
    DB?: D1Database;
}

const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_COLOR = '#1a1a7a';

function sanitizeColor(input: unknown, fallback = DEFAULT_COLOR): string {
    if (typeof input === 'string' && HEX_COLOR_REGEX.test(input.trim())) {
        return input.trim().toLowerCase();
    }
    return fallback;
}

function sanitizeUserId(input: unknown, fallback?: string): string {
    if (typeof input === 'string' && SAFE_ID_REGEX.test(input.trim())) {
        return input.trim();
    }
    return fallback || crypto.randomUUID();
}

function sanitizeMessageId(input: unknown): string {
    if (typeof input === 'string' && SAFE_ID_REGEX.test(input.trim())) {
        return input.trim();
    }
    return generateUUIDv7();
}

function sanitizeUsername(input: unknown, fallback = 'Anonymous'): string {
    if (typeof input !== 'string') return fallback;
    const cleaned = input.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 24);
    return cleaned || fallback;
}

function sanitizeMetadata(input: unknown): Record<string, unknown> | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined;
    }
    try {
        const serialized = JSON.stringify(input);
        if (serialized.length > 1024) return undefined;
        return JSON.parse(serialized) as Record<string, unknown>;
    } catch {
        return undefined;
    }
}

/**
 * Generates an RFC 9562 time-ordered UUIDv7 for deterministic, collision-free
 * chronological sorting and cursor pagination.
 */
export function generateUUIDv7(now = Date.now()): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);

    // 48-bit big-endian Unix epoch timestamp in ms
    const timeBig = BigInt(now);
    bytes[0] = Number((timeBig >> 40n) & 0xffn);
    bytes[1] = Number((timeBig >> 32n) & 0xffn);
    bytes[2] = Number((timeBig >> 24n) & 0xffn);
    bytes[3] = Number((timeBig >> 16n) & 0xffn);
    bytes[4] = Number((timeBig >> 8n) & 0xffn);
    bytes[5] = Number(timeBig & 0xffn);

    // Version 7 (0111)
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    // Variant RFC 4122 / 9562 (10xx)
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class ChatRoom extends DurableObject<ChatEnv> {
    private readonly MAX_TOKENS = 30;
    private readonly REFILL_RATE_PER_MS = 30 / 60000; // 30 messages per minute
    private readonly MAX_CONTENT_LENGTH = 2000;
    private readonly MAX_STORED_MESSAGES_PER_ROOM = 2000;

    constructor(ctx: DurableObjectState, env: ChatEnv) {
        super(ctx, env);

        // Zero-wakeup heartbeat: edge runtime replies 'pong' automatically
        // without waking up the hibernated Durable Object isolate.
        this.ctx.setWebSocketAutoResponse(
            new WebSocketRequestResponsePair('ping', 'pong')
        );

        // Cleanup any stale closing/closed sockets on wake-up
        for (const ws of this.ctx.getWebSockets()) {
            if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
                try {
                    ws.close();
                } catch {
                    // Already closed
                }
            }
        }

        // Initialize zero-RTT embedded SQLite schema inside this Durable Object
        this.ctx.blockConcurrencyWhile(async () => {
            this.ctx.storage.sql.exec(`
                CREATE TABLE IF NOT EXISTS messages (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL,
                    username TEXT NOT NULL,
                    color TEXT NOT NULL DEFAULT '#1a1a7a',
                    content TEXT NOT NULL,
                    metadata TEXT DEFAULT NULL,
                    timestamp INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id DESC);
                CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp DESC);
            `);
        });
    }

    // ==================== Native Durable Object RPC Methods ====================

    /**
     * Retrieves paginated chat history directly from embedded SQLite (< 0.4ms, zero sync lag).
     * Supports both UUIDv7 cursor (`before` = message ID) and legacy ms timestamp cursor.
     */
    async getMessages(limit = 30, before?: string): Promise<StoredMessage[]> {
        const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));

        let rows: Record<string, SqlStorageValue>[];
        if (before && /^\d+$/.test(before)) {
            rows = this.ctx.storage.sql
                .exec(
                    `SELECT id, user_id, username, color, content, metadata, timestamp
                     FROM messages
                     WHERE timestamp < ?
                     ORDER BY id DESC
                     LIMIT ?`,
                    Number(before),
                    safeLimit
                )
                .toArray();
        } else if (before && SAFE_ID_REGEX.test(before)) {
            rows = this.ctx.storage.sql
                .exec(
                    `SELECT id, user_id, username, color, content, metadata, timestamp
                     FROM messages
                     WHERE id < ?
                     ORDER BY id DESC
                     LIMIT ?`,
                    before,
                    safeLimit
                )
                .toArray();
        } else {
            rows = this.ctx.storage.sql
                .exec(
                    `SELECT id, user_id, username, color, content, metadata, timestamp
                     FROM messages
                     ORDER BY id DESC
                     LIMIT ?`,
                    safeLimit
                )
                .toArray();
        }

        return rows.reverse().map((row) => {
            const ts = Number(row.timestamp) || Date.now();
            let parsedMeta: Record<string, unknown> | undefined;
            if (typeof row.metadata === 'string' && row.metadata.length > 0) {
                try {
                    parsedMeta = JSON.parse(row.metadata);
                } catch {
                    parsedMeta = undefined;
                }
            }

            return {
                id: String(row.id),
                user_id: String(row.user_id),
                username: String(row.username),
                color: sanitizeColor(row.color),
                content: String(row.content),
                metadata: parsedMeta,
                timestamp: ts,
                created_at: new Date(ts).toISOString()
            };
        });
    }

    /**
     * Atomically clears room messages in embedded SQLite and notifies connected peers.
     */
    async clearMessages(): Promise<{ success: boolean }> {
        this.ctx.storage.sql.exec('DELETE FROM messages');
        this.broadcast({
            type: 'clear',
            timestamp: Date.now()
        });
        return { success: true };
    }

    /**
     * Lightweight room observability stats via Native Durable Object RPC.
     */
    async getRoomStats(): Promise<{ onlineUsers: number; totalMessages: number }> {
        const uniqueIds = new Set<string>();
        for (const ws of this.ctx.getWebSockets()) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            const sess = ws.deserializeAttachment() as SessionData | null;
            if (sess?.identified && sess.userId) {
                uniqueIds.add(sess.userId);
            }
        }
        const row = this.ctx.storage.sql.exec('SELECT COUNT(*) AS total FROM messages').one();
        return {
            onlineUsers: uniqueIds.size,
            totalMessages: Number(row?.total ?? 0)
        };
    }

    // ==================== HTTP / WebSocket Upgrade Handler ====================

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);

        if (url.pathname === '/websocket') {
            const upgradeHeader = request.headers.get('Upgrade');
            if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
                return new Response('Expected WebSocket', { status: 426 });
            }

            const initialUserId = sanitizeUserId(url.searchParams.get('userId'));

            const pair = new WebSocketPair();
            const [client, server] = Object.values(pair);

            // Tag socket with userId for O(1) targeted WebRTC signaling lookup
            this.ctx.acceptWebSocket(server, [`user:${initialUserId}`]);

            const sessionData: SessionData = {
                userId: initialUserId,
                username: 'Anonymous',
                color: DEFAULT_COLOR,
                identified: false,
                rateTokens: this.MAX_TOKENS,
                rateLastRefill: Date.now()
            };

            server.serializeAttachment(sessionData);

            return new Response(null, { status: 101, webSocket: client });
        }

        // Backward-compatible internal clear fallback
        if (url.pathname === '/clear') {
            await this.clearMessages();
            return new Response('OK');
        }

        return new Response('Not Found', { status: 404 });
    }

    // ==================== Hibernatable WebSocket Handlers ====================

    async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
        if (typeof message !== 'string') return;
        // Safety fallback in case 'ping' arrives without hitting auto-response
        if (message === 'ping') {
            this.safeSend(ws, 'pong');
            return;
        }

        try {
            const data = JSON.parse(message);
            let session = ws.deserializeAttachment() as SessionData | null;
            if (!session) return;

            switch (data.type) {
                case 'identify': {
                    const prevIdentified = session.identified;
                    const userId = sanitizeUserId(data.userId, session.userId);
                    const username = sanitizeUsername(data.username, 'Murid Baru');
                    const color = sanitizeColor(data.color, DEFAULT_COLOR);

                    // Check if user already had another tab open before broadcasting 'join'
                    const hadExistingTab = this.hasOtherOpenTab(ws, userId);

                    session = {
                        ...session,
                        userId,
                        username,
                        color,
                        identified: true
                    };
                    ws.serializeAttachment(session);

                    if (!prevIdentified && !hadExistingTab) {
                        this.broadcast(
                            {
                                type: 'join',
                                userId: session.userId,
                                username: session.username,
                                color: session.color,
                                content: `${session.username} joined the chat`,
                                timestamp: Date.now()
                            },
                            ws
                        );
                    }

                    // Send authoritative online roster to the newly identified socket
                    this.sendOnlineUsersToClient(ws);
                    break;
                }

                case 'message': {
                    const rawContent = typeof data.content === 'string' ? data.content.trim() : '';
                    if (!rawContent) return;

                    const clientMsgId = sanitizeMessageId(data.id);

                    if (rawContent.length > this.MAX_CONTENT_LENGTH) {
                        this.safeSendJson(ws, {
                            type: 'error',
                            code: 'MESSAGE_TOO_LONG',
                            id: clientMsgId,
                            content: `Pesan maksimal ${this.MAX_CONTENT_LENGTH} karakter.`,
                            timestamp: Date.now()
                        });
                        return;
                    }

                    // Hibernation-safe Token Bucket rate limit check
                    if (!this.consumeRateToken(ws, session)) {
                        this.safeSendJson(ws, {
                            type: 'error',
                            code: 'RATE_LIMITED',
                            id: clientMsgId,
                            content: 'Terlalu cepat mengirim pesan! Tunggu beberapa detik ya.',
                            timestamp: Date.now()
                        });
                        return;
                    }

                    const now = Date.now();
                    const metadata = sanitizeMetadata(data.metadata);

                    // Idempotent insert: if client retries an un-ACKed message on reconnect,
                    // PRIMARY KEY conflict is safely ignored instead of duplicating the message.
                    const existing = this.ctx.storage.sql
                        .exec('SELECT timestamp FROM messages WHERE id = ? LIMIT 1', clientMsgId)
                        .toArray();

                    let finalTimestamp = now;
                    const isDuplicate = existing.length > 0;

                    if (isDuplicate) {
                        finalTimestamp = Number(existing[0].timestamp) || now;
                    } else {
                        this.ctx.storage.sql.exec(
                            `INSERT INTO messages (id, user_id, username, color, content, metadata, timestamp)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`,
                            clientMsgId,
                            session.userId,
                            session.username,
                            session.color,
                            rawContent,
                            metadata ? JSON.stringify(metadata) : null,
                            now
                        );

                        // Bounded retention guard so room SQLite storage stays lean
                        this.ctx.storage.sql.exec(
                            `DELETE FROM messages
                             WHERE id NOT IN (
                                 SELECT id FROM messages ORDER BY id DESC LIMIT ?
                             )`,
                            this.MAX_STORED_MESSAGES_PER_ROOM
                        );
                    }

                    // Send delivery ACK back to sender immediately
                    this.safeSendJson(ws, {
                        type: 'ack',
                        id: clientMsgId,
                        timestamp: finalTimestamp
                    });

                    // Broadcast only once (skip re-broadcasting idempotent retries)
                    if (!isDuplicate) {
                        this.broadcast(
                            {
                                type: 'message',
                                id: clientMsgId,
                                userId: session.userId,
                                username: session.username,
                                color: session.color,
                                content: rawContent,
                                timestamp: finalTimestamp,
                                metadata
                            },
                            ws
                        );
                    }
                    break;
                }

                case 'update_profile': {
                    const oldUsername = session.username;
                    const newUsername = sanitizeUsername(data.username, session.username);
                    const newColor = sanitizeColor(data.color, session.color);

                    session = {
                        ...session,
                        username: newUsername,
                        color: newColor
                    };
                    ws.serializeAttachment(session);

                    // Sync updated profile across any other open tabs of this same user
                    for (const otherWs of this.getSocketsForUser(session.userId)) {
                        if (otherWs !== ws) {
                            const otherSess = otherWs.deserializeAttachment() as SessionData | null;
                            if (otherSess) {
                                otherWs.serializeAttachment({
                                    ...otherSess,
                                    username: newUsername,
                                    color: newColor
                                });
                            }
                        }
                    }

                    this.broadcast({
                        type: 'profile_updated',
                        userId: session.userId,
                        username: session.username,
                        oldUsername,
                        color: session.color,
                        content:
                            oldUsername !== session.username
                                ? `${oldUsername} sekarang bernama ${session.username}`
                                : `${session.username} mengganti warna tinta`,
                        timestamp: Date.now()
                    });
                    break;
                }

                case 'typing': {
                    const typingNow = Date.now();
                    const lastBroadcast = session.lastTypingBroadcast || 0;

                    if (typingNow - lastBroadcast > 2000) {
                        session.lastTypingBroadcast = typingNow;
                        ws.serializeAttachment(session);

                        const totalSockets = this.ctx.getWebSockets().length;
                        if (totalSockets < 100) {
                            this.broadcast(
                                {
                                    type: 'typing',
                                    userId: session.userId,
                                    username: session.username,
                                    color: session.color,
                                    timestamp: typingNow
                                },
                                ws
                            );
                        }
                    }
                    break;
                }

                case 'stop_typing': {
                    const totalSockets = this.ctx.getWebSockets().length;
                    if (totalSockets < 100) {
                        this.broadcast(
                            {
                                type: 'stop_typing',
                                userId: session.userId,
                                username: session.username,
                                color: session.color,
                                timestamp: Date.now()
                            },
                            ws
                        );
                    }
                    break;
                }

                case 'signal': {
                    if (typeof data.to !== 'string' || !SAFE_ID_REGEX.test(data.to)) return;
                    const payloadStr =
                        typeof data.content === 'string'
                            ? data.content
                            : JSON.stringify(data.content ?? {});
                    if (payloadStr.length > 65536) return; // Guard huge SDP/ICE abuse

                    const targetSockets = this.getSocketsForUser(data.to);
                    const packetStr = JSON.stringify({
                        type: 'signal',
                        userId: session.userId,
                        username: session.username,
                        color: session.color,
                        content: payloadStr,
                        timestamp: Date.now()
                    });

                    for (const targetWs of targetSockets) {
                        if (targetWs !== ws && targetWs.readyState === WebSocket.OPEN) {
                            this.safeSend(targetWs, packetStr);
                        }
                    }
                    break;
                }
            }
        } catch (error) {
            console.error('Error processing WebSocket message:', error);
        }
    }

    async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean) {
        const session = ws.deserializeAttachment() as SessionData | null;

        try {
            ws.close(code, reason || 'Client disconnected');
        } catch {
            // Ignore if already closed
        }

        if (session?.identified && !this.hasOtherOpenTab(ws, session.userId)) {
            this.broadcast(
                {
                    type: 'leave',
                    userId: session.userId,
                    username: session.username,
                    color: session.color,
                    content: `${session.username} left the chat`,
                    timestamp: Date.now()
                },
                ws
            );
        }
    }

    async webSocketError(ws: WebSocket, error: unknown) {
        console.error('WebSocket error:', error);
        try {
            ws.close(1011, 'WebSocket error');
        } catch {
            // Ignore
        }
    }

    // ==================== Internal Helpers ====================

    /**
     * O(1) tag-first socket lookup for a specific userId, with attachment fallback
     * in case the user changed userId mid-connection without re-opening the socket.
     */
    private getSocketsForUser(userId: string): WebSocket[] {
        const tagged = this.ctx.getWebSockets(`user:${userId}`);
        const validTagged = tagged.filter((ws) => {
            if (ws.readyState !== WebSocket.OPEN) return false;
            const sess = ws.deserializeAttachment() as SessionData | null;
            return !sess || sess.userId === userId;
        });

        if (validTagged.length > 0) {
            return validTagged;
        }

        return this.ctx.getWebSockets().filter((ws) => {
            if (ws.readyState !== WebSocket.OPEN) return false;
            const sess = ws.deserializeAttachment() as SessionData | null;
            return sess?.userId === userId;
        });
    }

    private hasOtherOpenTab(excludeWs: WebSocket, userId: string): boolean {
        for (const ws of this.getSocketsForUser(userId)) {
            if (ws !== excludeWs && ws.readyState === WebSocket.OPEN) {
                const sess = ws.deserializeAttachment() as SessionData | null;
                if (sess?.identified) {
                    return true;
                }
            }
        }
        return false;
    }

    private consumeRateToken(ws: WebSocket, session: SessionData): boolean {
        const now = Date.now();
        const prevTokens =
            typeof session.rateTokens === 'number' ? session.rateTokens : this.MAX_TOKENS;
        const lastRefill =
            typeof session.rateLastRefill === 'number' ? session.rateLastRefill : now;

        const elapsed = Math.max(0, now - lastRefill);
        const refilled = Math.min(
            this.MAX_TOKENS,
            prevTokens + elapsed * this.REFILL_RATE_PER_MS
        );

        if (refilled < 1) {
            session.rateTokens = refilled;
            session.rateLastRefill = now;
            ws.serializeAttachment(session);
            return false;
        }

        session.rateTokens = refilled - 1;
        session.rateLastRefill = now;
        ws.serializeAttachment(session);
        return true;
    }

    private broadcast(packet: OutboundPacket, exclude?: WebSocket) {
        const packetStr = JSON.stringify(packet);

        if (packet.to) {
            for (const targetWs of this.getSocketsForUser(packet.to)) {
                if (targetWs !== exclude && targetWs.readyState === WebSocket.OPEN) {
                    this.safeSend(targetWs, packetStr);
                }
            }
            return;
        }

        for (const ws of this.ctx.getWebSockets()) {
            if (ws !== exclude && ws.readyState === WebSocket.OPEN) {
                this.safeSend(ws, packetStr);
            }
        }
    }

    private sendOnlineUsersToClient(clientWs: WebSocket) {
        const uniqueUsers = new Map<string, OnlineUser>();

        for (const ws of this.ctx.getWebSockets()) {
            if (ws.readyState !== WebSocket.OPEN) continue;
            const sess = ws.deserializeAttachment() as SessionData | null;
            if (!sess?.userId) continue;
            // Include identified users and the requesting socket itself
            if (!sess.identified && ws !== clientWs) continue;

            if (!uniqueUsers.has(sess.userId)) {
                uniqueUsers.set(sess.userId, {
                    userId: sess.userId,
                    username: sess.username,
                    color: sanitizeColor(sess.color)
                });
            }
        }

        this.safeSendJson(clientWs, {
            type: 'online_users',
            users: Array.from(uniqueUsers.values()),
            timestamp: Date.now()
        });
    }

    private safeSendJson(ws: WebSocket, packet: OutboundPacket) {
        this.safeSend(ws, JSON.stringify(packet));
    }

    private safeSend(ws: WebSocket, payload: string) {
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
            ws.send(payload);
        } catch (error) {
            console.error('Error sending WebSocket frame:', error);
        }
    }
}
