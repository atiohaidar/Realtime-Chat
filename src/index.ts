import { Hono } from 'hono';
import { ChatRoom } from './chat';

export { ChatRoom };

type Bindings = {
    CHAT_ROOM: DurableObjectNamespace<ChatRoom>;
    DB?: D1Database;
    ASSETS: Fetcher;
    // Optional Cloudflare Managed Anycast TURN credentials
    TURN_KEY_ID?: string;
    TURN_API_TOKEN?: string;
    // Optional shared secret to lock down room clearing in public deployments
    CLEAR_ROOM_TOKEN?: string;
};

const SAFE_ROOM_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

interface IceServerConfig {
    urls: string | string[];
    username?: string;
    credential?: string;
}

const FALLBACK_ICE_SERVERS: IceServerConfig[] = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
];

function sanitizeRoomId(raw: string | undefined): string {
    if (raw && SAFE_ROOM_REGEX.test(raw.trim())) {
        return raw.trim();
    }
    return 'general';
}

const app = new Hono<{ Bindings: Bindings }>();

// Standard security headers middleware
app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'SAMEORIGIN');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
});

// Route to serve architecture visualization page
app.get('/flow', async (c) => {
    const url = new URL(c.req.url);
    url.pathname = '/flow.html';
    return c.env.ASSETS?.fetch(new Request(url.toString())) || c.notFound();
});

// WebSocket upgrade endpoint - forwards to room's stateful Durable Object
app.get('/ws', async (c) => {
    const roomId = sanitizeRoomId(c.req.query('room'));
    const id = c.env.CHAT_ROOM.idFromName(roomId);
    const stub = c.env.CHAT_ROOM.get(id);

    const url = new URL(c.req.url);
    url.pathname = '/websocket';

    return stub.fetch(new Request(url.toString(), c.req.raw));
});

// Paginated message history via zero-RTT Native Durable Object RPC
app.get('/api/messages', async (c) => {
    const roomId = sanitizeRoomId(c.req.query('room'));
    const limit = Math.max(1, Math.min(parseInt(c.req.query('limit') || '30', 10) || 30, 100));
    const before = c.req.query('before') || undefined;

    try {
        const id = c.env.CHAT_ROOM.idFromName(roomId);
        const stub = c.env.CHAT_ROOM.get(id);
        const messages = await stub.getMessages(limit, before);

        const response = c.json({ messages });
        // Always serve authoritative real-time state from Embedded SQLite (zero sync gap)
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } catch (error) {
        console.error('Error fetching messages via DO RPC:', error);
        return c.json({ messages: [], error: 'Failed to load messages' }, 500);
    }
});

// Protected endpoint to clear room messages via Native Durable Object RPC
app.delete('/api/messages', async (c) => {
    const roomId = sanitizeRoomId(c.req.query('room'));

    // CSRF & accidental curl protection: verify same-origin (when Origin present) + explicit header
    const origin = c.req.header('Origin');
    if (origin) {
        try {
            const originHost = new URL(origin).host;
            const reqHost = new URL(c.req.url).host;
            if (originHost !== reqHost) {
                return c.json({ success: false, error: 'Cross-origin request forbidden' }, 403);
            }
        } catch {
            return c.json({ success: false, error: 'Invalid Origin header' }, 403);
        }
    }

    if (c.req.header('X-Confirm-Clear') !== 'true') {
        return c.json({ success: false, error: 'Missing X-Confirm-Clear confirmation header' }, 400);
    }

    // Optional operator secret check if CLEAR_ROOM_TOKEN is set in environment
    if (c.env.CLEAR_ROOM_TOKEN) {
        const providedToken = c.req.header('X-Clear-Token');
        if (providedToken !== c.env.CLEAR_ROOM_TOKEN) {
            return c.json({ success: false, error: 'Unauthorized clear token' }, 401);
        }
    }

    try {
        const id = c.env.CHAT_ROOM.idFromName(roomId);
        const stub = c.env.CHAT_ROOM.get(id);
        await stub.clearMessages();

        return c.json({ success: true });
    } catch (error) {
        console.error('Error clearing messages via DO RPC:', error);
        return c.json({ success: false, error: 'Failed to clear room' }, 500);
    }
});

// Room observability stats via Native Durable Object RPC
app.get('/api/room/stats', async (c) => {
    const roomId = sanitizeRoomId(c.req.query('room'));
    try {
        const id = c.env.CHAT_ROOM.idFromName(roomId);
        const stub = c.env.CHAT_ROOM.get(id);
        const stats = await stub.getRoomStats();
        const response = c.json(stats);
        response.headers.set('Cache-Control', 'no-store');
        return response;
    } catch (error) {
        console.error('Error fetching room stats via DO RPC:', error);
        return c.json({ error: 'Failed to load room stats' }, 500);
    }
});

// Ephemeral WebRTC ICE/TURN server generator (Cloudflare Managed Anycast TURN + STUN fallback)
app.get('/api/ice-servers', async (c) => {
    if (c.env.TURN_KEY_ID && c.env.TURN_API_TOKEN) {
        try {
            const cfRes = await fetch(
                `https://rtc.live.cloudflare.com/v1/turn/keys/${c.env.TURN_KEY_ID}/credentials/generate-ice-servers`,
                {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${c.env.TURN_API_TOKEN}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ ttl: 3600 })
                }
            );

            if (cfRes.ok) {
                const data = (await cfRes.json()) as { iceServers?: IceServerConfig[] };
                if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
                    const response = c.json({
                        iceServers: data.iceServers,
                        turnEnabled: true
                    });
                    response.headers.set('Cache-Control', 'private, max-age=300');
                    return response;
                }
            } else {
                console.warn('Cloudflare TURN API returned non-OK:', cfRes.status);
            }
        } catch (error) {
            console.error('Error generating Cloudflare TURN credentials:', error);
        }
    }

    const response = c.json({
        iceServers: FALLBACK_ICE_SERVERS,
        turnEnabled: false
    });
    response.headers.set('Cache-Control', 'public, max-age=300');
    return response;
});

// Catch-all route for SPA index.html
app.get('*', async (c) => {
    const url = new URL(c.req.url);
    url.pathname = '/index.html';
    return c.env.ASSETS?.fetch(new Request(url.toString())) || c.notFound();
});

export default app;
