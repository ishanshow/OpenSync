// OpenSync WebSocket Server
// Handles room management and video sync between clients

'use strict';

const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');

function positiveNumberEnv(name, fallback) {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const PORT = positiveNumberEnv('PORT', 3000);
const DEBUG = process.env.OPEN_SYNC_DEBUG === '1';

// Limits and timeouts
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z2-9]{6}$/;
const MAX_ROOMS = 500;
const MAX_CLIENTS_PER_ROOM = 32;
const MAX_TOTAL_CLIENTS = 2000;
const MAX_USERNAME_LENGTH = 24;
const MAX_URL_LENGTH = 2048;
const MAX_CHAT_LENGTH = 500;
const MAX_PAYLOAD_BYTES = 32 * 1024;
const RECONNECT_GRACE_MS = positiveNumberEnv('OPEN_SYNC_RECONNECT_GRACE_MS', 30 * 1000);
const EMPTY_ROOM_TTL_MS = positiveNumberEnv('OPEN_SYNC_EMPTY_ROOM_TTL_MS', 2 * 60 * 1000);
const ROOM_TTL_MS = positiveNumberEnv('OPEN_SYNC_ROOM_TTL_MS', 4 * 60 * 60 * 1000);
const READY_TIMEOUT_MS = positiveNumberEnv('OPEN_SYNC_READY_TIMEOUT_MS', 15 * 1000);
const NAVIGATING_WINDOW_MS = 3 * 1000;
const HEARTBEAT_INTERVAL_MS = 60 * 1000;
const RATE_WINDOW_MS = 10 * 1000;
const MAX_MESSAGES_PER_WINDOW = 150;

const VALID_PLATFORMS = new Set([
    'netflix',
    'primevideo',
    'hotstar',
    'youtube',
    'global'
]);

const rooms = new Map();

// CORS headers for cross-origin health checks from extension content scripts
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
};

function debug(...args) {
    if (DEBUG) console.log('[OpenSync Server]', ...args);
}

function info(...args) {
    console.log('[OpenSync Server]', ...args);
}

// Create HTTP server with /health endpoint so wake pings and health checks work
const httpServer = http.createServer((req, res) => {
    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
    }

    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/health' && req.method === 'GET') {
        res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            ...CORS_HEADERS
        });
        res.end(JSON.stringify({
            status: 'ok',
            rooms: rooms.size,
            clients: wss.clients.size,
            uptime: Math.floor(process.uptime()),
            version: 2
        }));
    } else {
        res.writeHead(404, CORS_HEADERS);
        res.end();
    }
});

// Create WebSocket server attached to the HTTP server
const wss = new WebSocket.Server({
    server: httpServer,
    maxPayload: MAX_PAYLOAD_BYTES
});

// Start listening
httpServer.listen(PORT, () => {
    info(`Listening on port ${PORT}`);
});

// Generate an unguessable room code
function generateRoomCode() {
    for (let attempt = 0; attempt < 100; attempt++) {
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += ROOM_CODE_ALPHABET.charAt(crypto.randomInt(0, ROOM_CODE_ALPHABET.length));
        }
        if (!rooms.has(code)) return code;
    }

    // Practically impossible, but never return a duplicate.
    throw new Error('Failed to generate a unique room code');
}

function sendToClient(ws, type, payload = {}) {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
            type,
            payload,
            timestamp: Date.now()
        }));
    }
}

function broadcastToRoom(roomCode, type, payload, excludeWs = null) {
    const room = rooms.get(roomCode);
    if (!room) return;

    room.clients.forEach((client) => {
        if (client.ws !== excludeWs && client.ws.readyState === WebSocket.OPEN) {
            sendToClient(client.ws, type, payload);
        }
    });
}

function participantCount(room) {
    return room.clients.size + room.pendingDisconnects.size;
}

function identityFor(clientData) {
    if (clientData.clientId) return `client:${clientData.clientId}`;
    return `legacy:${clientData.username}`;
}

function sanitizeUsername(value, fallback = 'Guest') {
    if (typeof value !== 'string') return fallback;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return cleaned.substring(0, MAX_USERNAME_LENGTH) || fallback;
}

function sanitizeClientId(value) {
    if (typeof value !== 'string') return null;
    const cleaned = value.trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(cleaned)) return null;
    return cleaned;
}

function sanitizePlatform(value) {
    return typeof value === 'string' && VALID_PLATFORMS.has(value) ? value : null;
}

function sanitizeRoomCode(value) {
    if (typeof value !== 'string') return null;
    const code = value.trim().toUpperCase();
    return ROOM_CODE_RE.test(code) ? code : null;
}

function sanitizeTime(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.min(value, 60 * 60 * 24 * 30) // 30 days
        : null;
}

function sanitizeUrl(value) {
    if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;

    try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.href;
    } catch (error) {
        return null;
    }
}

function sanitizePlaybackRate(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
    return Math.min(Math.max(value, 0.25), 4);
}

function getEffectiveVideoState(room) {
    if (!room.videoState) return null;

    const state = { ...room.videoState };
    if (state.isPlaying) {
        const elapsed = Math.max(0, Date.now() - (state.lastUpdated || Date.now())) / 1000;
        state.currentTime = (Number(state.currentTime) || 0) + elapsed;
    }
    delete state.lastUpdated;
    return state;
}

function clearRoomReadyTimeout(room) {
    if (room.readyTimeout) {
        clearTimeout(room.readyTimeout);
        room.readyTimeout = null;
    }
}

function clearRoomDeleteTimeout(room) {
    if (room.deleteTimeout) {
        clearTimeout(room.deleteTimeout);
        room.deleteTimeout = null;
    }
}

function scheduleRoomDeletion(room) {
    if (room.deleteTimeout) return;
    if (room.clients.size > 0 || room.pendingDisconnects.size > 0) return;

    room.deleteTimeout = setTimeout(() => {
        room.deleteTimeout = null;
        if (!rooms.has(room.code)) return;
        if (room.clients.size === 0 && room.pendingDisconnects.size === 0) {
            rooms.delete(room.code);
            clearRoomReadyTimeout(room);
            info(`Room ${room.code} deleted (empty)`);
        }
    }, EMPTY_ROOM_TTL_MS);

    if (room.deleteTimeout.unref) room.deleteTimeout.unref();
}

function cancelRoomDeletion(room) {
    if (room.deleteTimeout) {
        clearRoomDeleteTimeout(room);
        debug(`Room ${room.code} deletion cancelled`);
    }
}

function chooseNewHost(room, reason) {
    if (room.clients.size === 0) {
        room.host = null;
        room.hostIdentity = null;
        return;
    }

    const next = [...room.clients.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0];
    room.clients.forEach((client) => {
        client.isHost = client === next;
    });

    room.host = next.ws;
    room.hostIdentity = identityFor(next);

    debug(`New host for ${room.code}: ${next.username} (${reason})`);

    broadcastToRoom(room.code, 'HOST_CHANGED', {
        username: next.username,
        participantId: next.participantId,
        isHost: true,
        participants: participantCount(room),
        reason
    });
}

function clearClientData(clientData) {
    clientData.roomCode = null;
    clientData.username = null;
    clientData.clientId = null;
    clientData.participantId = null;
    clientData.isHost = false;
    clientData.currentUrl = null;
    clientData.isReady = true;
    clientData.isNavigating = false;

    if (clientData.navigationTimer) {
        clearTimeout(clientData.navigationTimer);
        clientData.navigationTimer = null;
    }
}

function markAllNotReady(room, readyWs) {
    room.clients.forEach((client) => {
        client.isReady = client.ws === readyWs;
    });
}

function countReady(room) {
    let ready = 0;
    let total = 0;
    room.clients.forEach((client) => {
        total++;
        if (client.isReady) ready++;
    });
    return { ready, total };
}

function maybeFinishReady(room) {
    if (!room.pendingSync) return;

    const { ready, total } = countReady(room);
    if (total > 0 && ready === total) {
        finishReady(room, false, 'all-ready');
    } else if (total > 0) {
        room.clients.forEach((client) => {
            sendToClient(client.ws, 'WAITING_FOR_OTHERS', { ready, total });
        });
    }
}

function finishReady(room, forced, reason) {
    if (!room.pendingSync) return;

    clearRoomReadyTimeout(room);

    const pending = room.pendingSync;
    room.pendingSync = null;

    const syncTime = sanitizeTime(pending.currentTime) ?? 0;
    room.videoState = {
        currentTime: syncTime,
        isPlaying: true,
        playbackRate: 1,
        lastUpdated: Date.now()
    };

    room.clients.forEach((client) => {
        client.isReady = true;
        client.isNavigating = false;
    });

    const { total } = countReady(room);
    debug(`ALL_READY for ${room.code} at ${syncTime}s (${reason}, forced=${forced})`);

    broadcastToRoom(room.code, 'ALL_READY', {
        currentTime: syncTime,
        isPlaying: true,
        participants: total,
        forced
    });
}

function scheduleReadyTimeout(room) {
    clearRoomReadyTimeout(room);
    room.readyTimeout = setTimeout(() => {
        room.readyTimeout = null;
        if (room.pendingSync) {
            info(`Room ${room.code} readiness timeout; forcing sync`);
            finishReady(room, true, 'timeout');
        }
    }, READY_TIMEOUT_MS);

    if (room.readyTimeout.unref) room.readyTimeout.unref();
}

function startPendingSync(room, syncTime) {
    clearRoomReadyTimeout(room);

    room.pendingSync = {
        currentTime: syncTime,
        startedAt: Date.now()
    };

    room.videoState = {
        currentTime: syncTime,
        isPlaying: false,
        playbackRate: 1,
        lastUpdated: Date.now()
    };

    // Every participant, including the sender, must confirm that its player
    // has loaded the new content before the room starts playing.
    markAllNotReady(room, null);
    scheduleReadyTimeout(room);
}

function leaveCurrentRoom(clientData, isExplicitLeave, reason = 'leave') {
    const roomCode = clientData.roomCode;
    if (!roomCode) {
        clearClientData(clientData);
        return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
        clearClientData(clientData);
        return;
    }

    const clientInRoom = room.clients.get(clientData.ws);
    if (!clientInRoom) {
        // This socket was already replaced by a reconnecting session.
        clearClientData(clientData);
        return;
    }

    const wasHost = clientData.isHost;
    const username = clientData.username;
    const identity = identityFor(clientData);

    room.clients.delete(clientData.ws);

    if (room.pendingDisconnects.has(identity)) {
        const pending = room.pendingDisconnects.get(identity);
        clearTimeout(pending.timeout);
        room.pendingDisconnects.delete(identity);
    }

    if (isExplicitLeave) {
        broadcastToRoom(roomCode, 'USER_LEFT', {
            username,
            participants: participantCount(room)
        });
    }

    if (wasHost) {
        chooseNewHost(room, isExplicitLeave ? 'host-left' : 'host-disconnected');
    }

    maybeFinishReady(room);

    if (room.clients.size === 0 && room.pendingDisconnects.size === 0) {
        scheduleRoomDeletion(room);
    }

    clearClientData(clientData);
}

function expirePendingDisconnect(room, identity) {
    const pending = room.pendingDisconnects.get(identity);
    if (!pending) return;

    room.pendingDisconnects.delete(identity);

    broadcastToRoom(room.code, 'USER_LEFT', {
        username: pending.username,
        participants: participantCount(room)
    });

    if (pending.wasHost) {
        chooseNewHost(room, 'host-timeout');
    }

    maybeFinishReady(room);

    if (room.clients.size === 0 && room.pendingDisconnects.size === 0) {
        scheduleRoomDeletion(room);
    }
}

function handleDisconnect(clientData) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) {
        clearClientData(clientData);
        return;
    }

    const clientInRoom = room.clients.get(clientData.ws);
    if (!clientInRoom) {
        // Already replaced by a reconnecting socket.
        clearClientData(clientData);
        return;
    }

    const username = clientData.username;
    const identity = identityFor(clientData);
    const wasHost = clientData.isHost;

    room.clients.delete(clientData.ws);

    // If another connection with the same identity is already present, this was
    // a stale socket and should not be added to the pending list.
    for (const client of room.clients.values()) {
        if (identityFor(client) === identity) {
            clearClientData(clientData);
            return;
        }
    }

    if (room.pendingDisconnects.has(identity)) {
        clearTimeout(room.pendingDisconnects.get(identity).timeout);
    }

    const pending = {
        username,
        wasHost,
        timeout: null,
        disconnectedAt: Date.now()
    };

    pending.timeout = setTimeout(() => {
        expirePendingDisconnect(room, identity);
    }, RECONNECT_GRACE_MS);
    if (pending.timeout.unref) pending.timeout.unref();

    room.pendingDisconnects.set(identity, pending);
    debug(`${username} disconnected from ${room.code}; grace period started`);

    maybeFinishReady(room);
    clearClientData(clientData);
}

// Handle new connection
wss.on('connection', (ws) => {
    if (wss.clients.size > MAX_TOTAL_CLIENTS) {
        ws.close(1013, 'Server at capacity');
        return;
    }

    debug('New client connected');

    ws.isAlive = true;
    ws.on('pong', () => {
        ws.isAlive = true;
    });

    const clientData = {
        ws,
        roomCode: null,
        username: null,
        clientId: null,
        participantId: null,
        isHost: false,
        currentUrl: null,
        isNavigating: false,
        navigationTimer: null,
        isReady: true,
        joinedAt: Date.now(),
        rateWindowStartedAt: Date.now(),
        rateCount: 0,
        joinAttempts: 0
    };

    ws.on('message', (data) => {
        ws.isAlive = true;

        if (!checkRateLimit(ws, clientData)) return;

        try {
            const message = JSON.parse(data.toString());
            if (!message || typeof message.type !== 'string') return;
            handleMessage(ws, clientData, message);
        } catch (error) {
            debug('Failed to parse message:', error.message);
        }
    });

    ws.on('close', () => {
        handleDisconnect(clientData);
    });

    ws.on('error', (error) => {
        debug('WebSocket error:', error.message);
    });
});

function checkRateLimit(ws, clientData) {
    const now = Date.now();

    if (now - clientData.rateWindowStartedAt > RATE_WINDOW_MS) {
        clientData.rateWindowStartedAt = now;
        clientData.rateCount = 0;
    }

    clientData.rateCount++;
    if (clientData.rateCount > MAX_MESSAGES_PER_WINDOW) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Rate limit exceeded' });
        ws.close(4008, 'Rate limit exceeded');
        return false;
    }

    return true;
}

const interval = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) {
            debug('Terminating inactive client');
            return ws.terminate();
        }

        ws.isAlive = false;
        ws.ping();
    });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
    clearInterval(interval);
});

wss.on('error', (error) => {
    console.error('[OpenSync Server] WebSocket server error:', error);
});

function handleMessage(ws, clientData, message) {
    const { type, payload } = message;
    const safePayload = payload && typeof payload === 'object' ? payload : {};

    debug('Received:', type);

    switch (type) {
        case 'CREATE_ROOM':
            handleCreateRoom(ws, clientData, safePayload);
            break;

        case 'JOIN_ROOM':
            handleJoinRoom(ws, clientData, safePayload);
            break;

        case 'LEAVE_ROOM':
            leaveCurrentRoom(clientData, true, 'explicit-leave');
            break;

        case 'PLAY':
        case 'PAUSE':
        case 'SEEK':
        case 'BUFFER':
            handleVideoControl(clientData, type, safePayload);
            break;

        case 'SYNC':
            handleSync(clientData, safePayload);
            break;

        case 'SYNC_REQUEST':
            handleSyncRequest(clientData);
            break;

        case 'CHAT':
            handleChat(clientData, safePayload);
            break;

        case 'URL_CHANGE':
            handleUrlChange(clientData, safePayload);
            break;

        case 'VIDEO_READY':
            handleVideoReady(clientData);
            break;

        case 'FORCE_SYNC':
            handleForceSync(clientData, safePayload);
            break;

        case 'PING':
            sendToClient(ws, 'PONG', {});
            break;

        default:
            debug('Unknown message type:', type);
    }
}

function handleCreateRoom(ws, clientData, payload) {
    if (wss.clients.size > MAX_TOTAL_CLIENTS) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Server is at capacity' });
        ws.close(1013, 'Server at capacity');
        return;
    }

    if (rooms.size >= MAX_ROOMS) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Server is at capacity' });
        return;
    }

    if (clientData.roomCode) {
        leaveCurrentRoom(clientData, true, 'create-room');
    }

    const roomCode = generateRoomCode();
    const username = sanitizeUsername(payload.username, 'Host');
    const platform = sanitizePlatform(payload.platform);
    const clientId = sanitizeClientId(payload.clientId);

    const room = {
        code: roomCode,
        host: ws,
        hostIdentity: null,
        clients: new Map(),
        pendingDisconnects: new Map(),
        videoState: null,
        currentUrl: null,
        platform,
        pendingSync: null,
        readyTimeout: null,
        deleteTimeout: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
    };

    clientData.roomCode = roomCode;
    clientData.username = username;
    clientData.clientId = clientId;
    clientData.participantId = crypto.randomUUID();
    clientData.isHost = true;
    clientData.joinedAt = Date.now();
    clientData.isReady = true;

    room.hostIdentity = identityFor(clientData);
    room.clients.set(ws, clientData);
    rooms.set(roomCode, room);

    info(`Room ${roomCode} created (platform: ${platform || 'generic'})`);

    sendToClient(ws, 'ROOM_CREATED', {
        roomCode,
        participants: 1,
        platform,
        isHost: true,
        participantId: clientData.participantId,
        videoState: null
    });
}

function handleJoinRoom(ws, clientData, payload) {
    const roomCode = sanitizeRoomCode(payload.roomCode);
    if (!roomCode) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Invalid room code' });
        return;
    }

    const username = sanitizeUsername(payload.username, 'Guest');
    const clientId = sanitizeClientId(payload.clientId);

    // Limit repeated join attempts from a single connection.
    clientData.joinAttempts++;
    if (clientData.joinAttempts > 20) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Too many join attempts' });
        ws.close(4008, 'Too many join attempts');
        return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Room not found' });
        return;
    }

    const identity = clientId ? `client:${clientId}` : `legacy:${username}`;
    const alreadyInRoom = clientData.roomCode === roomCode;
    const hasPendingReconnect = room.pendingDisconnects.has(identity);
    const hasLiveSession = [...room.clients.values()].some(
        (client) => identityFor(client) === identity
    );
    // Reconnect/replacement sessions must be allowed even when the room is at
    // capacity, otherwise a full room can lock its own members out.
    if (!alreadyInRoom && !hasPendingReconnect && !hasLiveSession &&
        participantCount(room) >= MAX_CLIENTS_PER_ROOM) {
        sendToClient(ws, 'ROOM_ERROR', { message: 'Room is full' });
        return;
    }

    // Joining the room we are already in: make the request idempotent.
    if (alreadyInRoom) {
        if (!clientData.participantId) {
            clientData.participantId = crypto.randomUUID();
        }
        clientData.joinAttempts = 0;
        room.updatedAt = Date.now();

        sendToClient(ws, 'ROOM_JOINED', {
            roomCode,
            participants: participantCount(room),
            currentUrl: room.currentUrl,
            platform: room.platform,
            isHost: clientData.isHost,
            isReconnection: true,
            username: clientData.username,
            participantId: clientData.participantId,
            pendingSync: !!room.pendingSync
        });

        const state = getEffectiveVideoState(room);
        if (state) sendToClient(ws, 'SYNC', state);
        return;
    }

    // One socket = one room.
    if (clientData.roomCode) {
        leaveCurrentRoom(clientData, true, 'join-other-room');
    }

    cancelRoomDeletion(room);

    let isReconnection = false;
    let wasHost = false;

    // Reconnection within the grace period.
    const pending = room.pendingDisconnects.get(identity);
    if (pending) {
        clearTimeout(pending.timeout);
        room.pendingDisconnects.delete(identity);
        isReconnection = true;
        wasHost = pending.wasHost;
        debug(`${username} reconnected to ${roomCode} within grace period`);
    }

    // A still-open duplicate connection for the same client identity is a
    // replacement, not a second participant. Close the old socket.
    let replaced = null;
    for (const [existingWs, existingClient] of room.clients.entries()) {
        if (identityFor(existingClient) === identity && existingWs !== ws) {
            replaced = existingClient;
            room.clients.delete(existingWs);
            if (existingWs.readyState === WebSocket.OPEN) {
                existingWs.close(4001, 'Session replaced');
            }
            if (replaced.isHost) wasHost = true;
            isReconnection = true;
            break;
        }
    }

    clientData.roomCode = roomCode;
    clientData.username = username;
    clientData.clientId = clientId;
    clientData.participantId = crypto.randomUUID();
    clientData.isHost = wasHost;
    clientData.currentUrl = null;
    clientData.isReady = room.pendingSync ? false : true;
    clientData.isNavigating = false;
    clientData.joinedAt = Date.now();

    if (clientData.navigationTimer) {
        clearTimeout(clientData.navigationTimer);
        clientData.navigationTimer = null;
    }

    room.clients.set(ws, clientData);
    room.updatedAt = Date.now();
    clientData.joinAttempts = 0;

    if (wasHost) {
        room.host = ws;
        room.hostIdentity = identity;
    }

    // If the room has no live host and no host in its reconnect grace period,
    // the first client back becomes the host. This covers a host who reloads
    // after the grace period while the otherwise empty room is still alive.
    let assignedHost = false;
    const liveHost = room.host && room.host.readyState === WebSocket.OPEN;
    const hostPending = [...room.pendingDisconnects.values()].some((pending) => pending.wasHost);
    if (!clientData.isHost && !liveHost && !hostPending) {
        clientData.isHost = true;
        room.host = ws;
        room.hostIdentity = identity;
        assignedHost = true;
    }

    const participants = participantCount(room);

    sendToClient(ws, 'ROOM_JOINED', {
        roomCode,
        participants,
        currentUrl: room.currentUrl,
        platform: room.platform,
        isHost: clientData.isHost,
        isReconnection,
        username,
        participantId: clientData.participantId,
        pendingSync: !!room.pendingSync
    });

    if (!isReconnection) {
        broadcastToRoom(roomCode, 'USER_JOINED', {
            username,
            participantId: clientData.participantId,
            participants
        }, ws);
    }

    if (assignedHost) {
        broadcastToRoom(roomCode, 'HOST_CHANGED', {
            username,
            participantId: clientData.participantId,
            isHost: true,
            participants,
            reason: 'host-missing'
        }, ws);
    }

    const state = getEffectiveVideoState(room);
    if (state) {
        sendToClient(ws, 'SYNC', state);
    }

    debug(`${username} joined ${roomCode} (${participants} participants, reconnection=${isReconnection}, host=${clientData.isHost})`);
}

function handleVideoControl(clientData, type, payload) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    if (clientData.isNavigating) {
        debug(`Ignoring ${type} from ${clientData.username} (navigating)`);
        return;
    }

    if (room.pendingSync) {
        debug(`Ignoring ${type} from ${clientData.username} (room loading new video)`);
        return;
    }

    const currentTime = sanitizeTime(payload.currentTime);
    if (currentTime === null) return;

    const senderUrl = clientData.currentUrl || room.currentUrl;
    if (room.currentUrl && senderUrl && senderUrl !== room.currentUrl) {
        debug(`Ignoring ${type} from ${clientData.username} (different URL)`);
        return;
    }

    let isPlaying;
    const isBuffering = payload.isBuffering === true;
    if (type === 'SEEK') {
        isPlaying = typeof payload.isPlaying === 'boolean'
            ? payload.isPlaying
            : !!room.videoState?.isPlaying;
    } else if (type === 'BUFFER') {
        isPlaying = !isBuffering;
    } else {
        isPlaying = type === 'PLAY';
    }

    room.videoState = {
        currentTime,
        isPlaying,
        playbackRate: sanitizePlaybackRate(room.videoState?.playbackRate || 1),
        lastUpdated: Date.now()
    };
    room.updatedAt = Date.now();

    room.clients.forEach((client) => {
        if (client.ws === clientData.ws || client.ws.readyState !== WebSocket.OPEN) return;
        if (client.isNavigating) return;
        if (room.currentUrl && client.currentUrl && room.currentUrl !== client.currentUrl) return;

        sendToClient(client.ws, type, {
            currentTime,
            isPlaying,
            isBuffering,
            username: clientData.username
        });
    });
}

function handleSync(clientData, payload) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    if (clientData.isNavigating) return;
    if (room.pendingSync) return;

    const currentTime = sanitizeTime(payload.currentTime);
    if (currentTime === null) return;

    if (room.currentUrl && clientData.currentUrl && clientData.currentUrl !== room.currentUrl) {
        return;
    }

    room.videoState = {
        currentTime,
        isPlaying: payload.isPlaying === true,
        playbackRate: sanitizePlaybackRate(payload.playbackRate),
        lastUpdated: Date.now()
    };
    room.updatedAt = Date.now();

    const state = getEffectiveVideoState(room);
    room.clients.forEach((client) => {
        if (client.ws === clientData.ws || client.ws.readyState !== WebSocket.OPEN) return;
        if (client.isNavigating) return;
        if (room.currentUrl && client.currentUrl && room.currentUrl !== client.currentUrl) return;
        sendToClient(client.ws, 'SYNC', state);
    });
}

function handleSyncRequest(clientData) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    // Prefer the server's authoritative state. This works even if the host is
    // temporarily disconnected or did not yet update its client-side host flag.
    const state = getEffectiveVideoState(room);
    if (state) {
        sendToClient(clientData.ws, 'SYNC', state);
        return;
    }

    if (room.host && room.host.readyState === WebSocket.OPEN) {
        sendToClient(room.host, 'SYNC_REQUEST', {
            requestedBy: clientData.username
        });
    }
}

function handleChat(clientData, payload) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;
    if (typeof payload.text !== 'string') return;

    const text = payload.text.substring(0, MAX_CHAT_LENGTH);
    if (!text.trim()) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    debug(`Chat in ${roomCode}`);

    broadcastToRoom(roomCode, 'CHAT', {
        username: clientData.username,
        participantId: clientData.participantId,
        text
    }, clientData.ws);
}

function handleUrlChange(clientData, payload) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    // The room creator (or the transferred host) is the only authority allowed
    // to change the video. This prevents a participant from redirecting the
    // room to arbitrary content or phishing pages.
    if (!clientData.isHost) {
        sendToClient(clientData.ws, 'ACTION_DENIED', {
            action: 'URL_CHANGE',
            message: 'Only the host can change the video',
            currentUrl: room.currentUrl,
            platform: room.platform
        });
        return;
    }

    const url = sanitizeUrl(payload.url);
    if (!url) return;

    const platform = sanitizePlatform(payload.platform);
    if (platform) room.platform = platform;

    if (room.currentUrl === url) {
        clientData.currentUrl = url;
        clientData.isReady = true;
        room.updatedAt = Date.now();
        sendToClient(clientData.ws, 'URL_CHANGE_ACCEPTED', {
            waitingForOthers: !!room.pendingSync,
            syncTime: room.pendingSync ? room.pendingSync.currentTime : (room.videoState?.currentTime || 0)
        });
        maybeFinishReady(room);
        return;
    }

    const isInitialUrlSet = room.clients.size <= 1;
    const currentTime = sanitizeTime(payload.currentTime) ?? 0;

    clientData.currentUrl = url;
    clientData.isNavigating = true;
    if (clientData.navigationTimer) clearTimeout(clientData.navigationTimer);
    clientData.navigationTimer = setTimeout(() => {
        clientData.isNavigating = false;
        clientData.navigationTimer = null;
    }, NAVIGATING_WINDOW_MS);
    if (clientData.navigationTimer.unref) clientData.navigationTimer.unref();

    room.currentUrl = url;
    room.updatedAt = Date.now();

    if (isInitialUrlSet) {
        clearRoomReadyTimeout(room);
        room.pendingSync = null;
        room.videoState = {
            currentTime,
            isPlaying: false,
            playbackRate: 1,
            lastUpdated: Date.now()
        };
        clientData.isReady = true;
        debug(`Initial URL for ${roomCode}`);

        room.clients.forEach((client) => {
            if (client.ws !== clientData.ws) client.isReady = false;
        });

        sendToClient(clientData.ws, 'URL_CHANGE_ACCEPTED', {
            waitingForOthers: false,
            syncTime: currentTime
        });
        return;
    }

    clientData.isReady = true;
    startPendingSync(room, currentTime);

    room.clients.forEach((client) => {
        if (client.ws === clientData.ws) {
            // The sender is already on the new page in SPA navigation mode, but
            // it still needs to confirm that the new player is ready.
        } else {
            sendToClient(client.ws, 'URL_CHANGE', {
                url,
                username: clientData.username,
                platform: room.platform,
                syncTime: currentTime
            });
        }
    });

    sendToClient(clientData.ws, 'URL_CHANGE_ACCEPTED', {
        waitingForOthers: true,
        syncTime: currentTime
    });

    debug(`URL changed in ${roomCode} (platform=${room.platform || 'generic'})`);
}

function handleVideoReady(clientData) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    clientData.isReady = true;
    clientData.isNavigating = false;
    if (clientData.navigationTimer) {
        clearTimeout(clientData.navigationTimer);
        clientData.navigationTimer = null;
    }
    clientData.currentUrl = room.currentUrl;

    if (!room.pendingSync) return;

    maybeFinishReady(room);
}

function handleForceSync(clientData, payload) {
    const roomCode = clientData.roomCode;
    if (!roomCode) return;

    const room = rooms.get(roomCode);
    if (!room) return;

    const currentTime = sanitizeTime(payload.currentTime);
    if (currentTime === null) return;

    clearRoomReadyTimeout(room);
    room.pendingSync = null;
    room.clients.forEach((client) => {
        client.isReady = true;
        client.isNavigating = false;
    });

    room.videoState = {
        currentTime,
        isPlaying: true,
        playbackRate: 1,
        lastUpdated: Date.now()
    };
    room.updatedAt = Date.now();

    debug(`Force sync in ${roomCode} at ${currentTime}s`);

    room.clients.forEach((client) => {
        if (client.ws.readyState !== WebSocket.OPEN) return;
        sendToClient(client.ws, 'FORCE_SYNC', {
            currentTime,
            username: clientData.username
        });
    });
}

// Cleanup stale rooms periodically
setInterval(() => {
    const now = Date.now();

    rooms.forEach((room, code) => {
        if (room.clients.size === 0 &&
            room.pendingDisconnects.size === 0 &&
            now - room.createdAt > ROOM_TTL_MS) {
            clearRoomReadyTimeout(room);
            clearRoomDeleteTimeout(room);
            rooms.delete(code);
            info(`Cleaned up stale room ${code}`);
        }
    });
}, 60 * 60 * 1000);

// Log server ready
httpServer.on('listening', () => {
    info('Ready');
    info(`WebSocket URL: ws://localhost:${PORT}`);
    info(`Health endpoint: http://localhost:${PORT}/health`);
});

httpServer.on('error', (error) => {
    console.error('[OpenSync Server] Server error:', error);
});

process.on('unhandledRejection', (error) => {
    console.error('[OpenSync Server] Unhandled rejection:', error);
});

function shutdown(signal) {
    info(`${signal} received, shutting down...`);

    wss.clients.forEach((ws) => {
        try {
            ws.close(1001, 'Server shutting down');
        } catch (error) {
            // Ignore
        }
    });

    wss.close(() => {
        httpServer.close(() => {
            info('Server closed');
            process.exit(0);
        });
    });

    setTimeout(() => {
        process.exit(1);
    }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
