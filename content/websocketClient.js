// OpenSync WebSocket Client
// Handles real-time communication with sync server

const OpenSyncWebSocketClient = (function () {
    let ws = null;
    let serverUrl = (typeof OpenSyncProtocol !== 'undefined' && OpenSyncProtocol.DEFAULT_SERVER_URL) || 'wss://opensync.onrender.com';
    let roomCode = null;
    let username = 'User';
    let clientId = null;
    let isConnected = false;
    let reconnectAttempts = 0;
    let reconnectTimer = null;
    let eventCallbacks = {};
    let intentionalDisconnect = false;
    let isReconnecting = false;
    let keepaliveInterval = null;
    let pendingConnectReject = null;

    const MAX_RECONNECT_ATTEMPTS = 12;
    const RECONNECT_DELAY = 2000;
    const WS_CONNECT_TIMEOUT = 15000;
    const KEEPALIVE_INTERVAL = 30000;

    const WAKE_MAX_ATTEMPTS = 20;
    const WAKE_POLL_INTERVAL = 3000;
    const WAKE_FETCH_TIMEOUT = 8000;

    function normalizeServerUrl(url) {
        if (typeof OpenSyncProtocol !== 'undefined' && typeof OpenSyncProtocol.normalizeServerUrl === 'function') {
            return OpenSyncProtocol.normalizeServerUrl(url);
        }
        if (typeof url !== 'string') return null;

        let value = url.trim();
        if (!value) return null;

        value = value.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
        if (!/^wss?:\/\//i.test(value) && /^[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(value)) {
            value = 'ws://' + value;
        }

        try {
            const parsed = new URL(value);
            if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
            return parsed.href.replace(/\/$/, '');
        } catch (error) {
            return null;
        }
    }

    function rejectPendingConnect(error) {
        if (!pendingConnectReject) return;
        const rejectPrevious = pendingConnectReject;
        pendingConnectReject = null;
        rejectPrevious(error);
    }

    function getHttpUrl() {
        return serverUrl
            .replace(/^wss:\/\//, 'https://')
            .replace(/^ws:\/\//, 'http://');
    }

    function startKeepalive() {
        stopKeepalive();
        keepaliveInterval = setInterval(() => {
            if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
                send('PING', {});
            }
        }, KEEPALIVE_INTERVAL);
    }

    function stopKeepalive() {
        if (keepaliveInterval) {
            clearInterval(keepaliveInterval);
            keepaliveInterval = null;
        }
    }

    function wakeServer(onStatus, cancelToken = null) {
        const healthUrl = getHttpUrl() + '/health';
        let attempt = 0;

        return new Promise((resolve, reject) => {
            function isCancelled() {
                return !!(cancelToken && cancelToken.cancelled);
            }

            function finishCancelled() {
                reject(new Error('Server wake cancelled'));
            }

            function poll() {
                if (isCancelled()) {
                    finishCancelled();
                    return;
                }

                attempt++;
                if (onStatus) onStatus('waking', attempt);

                fetch(healthUrl, { signal: AbortSignal.timeout(WAKE_FETCH_TIMEOUT) })
                    .then(res => {
                        if (isCancelled()) {
                            finishCancelled();
                            return;
                        }
                        if (res.ok) {
                            if (onStatus) onStatus('ready', attempt);
                            resolve(true);
                        } else {
                            throw new Error('Non-OK status: ' + res.status);
                        }
                    })
                    .catch(err => {
                        if (isCancelled()) {
                            finishCancelled();
                            return;
                        }
                        if (attempt >= WAKE_MAX_ATTEMPTS) {
                            if (onStatus) onStatus('failed', attempt);
                            reject(new Error('Server did not wake after ' + WAKE_MAX_ATTEMPTS + ' attempts'));
                        } else {
                            setTimeout(poll, WAKE_POLL_INTERVAL);
                        }
                    });
            }
            poll();
        });
    }

    async function quickWake() {
        if (!serverUrl) return;
        try {
            await fetch(getHttpUrl() + '/health', {
                signal: AbortSignal.timeout(WAKE_FETCH_TIMEOUT)
            });
        } catch (error) {
            // Reconnect still proceeds; the server may already be up.
        }
    }

    function connect(url, callbacks = {}) {
        const previousUrl = serverUrl;
        const normalized = normalizeServerUrl(url || serverUrl);
        if (!normalized) {
            return Promise.reject(new Error('Invalid server URL'));
        }

        serverUrl = normalized;
        eventCallbacks = callbacks;

        if (!isReconnecting) {
            intentionalDisconnect = false;
        }

        // Reuse a healthy connection instead of opening a second socket.
        if (isConnected && ws && ws.readyState === WebSocket.OPEN && previousUrl === normalized) {
            return Promise.resolve(true);
        }

        if (ws) {
            rejectPendingConnect(new Error('Connection superseded'));
            const previousSocket = ws;
            ws = null;
            isConnected = false;
            stopKeepalive();

            if (previousSocket.readyState === WebSocket.CONNECTING ||
                previousSocket.readyState === WebSocket.OPEN) {
                try {
                    previousSocket.close(4000, 'Reconnecting');
                } catch (error) {
                    // Ignore
                }
            }
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            let timeoutId = null;
            let socket = null;

            function finishReject(error) {
                if (settled) return;
                settled = true;
                if (timeoutId) clearTimeout(timeoutId);
                if (pendingConnectReject === finishReject) pendingConnectReject = null;
                reject(error);
            }

            function finishResolve(value) {
                if (settled) return;
                settled = true;
                if (timeoutId) clearTimeout(timeoutId);
                if (pendingConnectReject === finishReject) pendingConnectReject = null;
                resolve(value);
            }

            pendingConnectReject = finishReject;

            try {
                socket = new WebSocket(serverUrl);
                ws = socket;

                socket.onopen = () => {
                    if (socket !== ws) {
                        try { socket.close(4000, 'Superseded'); } catch (error) {}
                        return;
                    }

                    isConnected = true;
                    reconnectAttempts = 0;

                    startKeepalive();

                    const wasReconnecting = isReconnecting;
                    isReconnecting = false;

                    if (eventCallbacks.onConnect) eventCallbacks.onConnect();
                    if (wasReconnecting && eventCallbacks.onReconnected) {
                        eventCallbacks.onReconnected();
                    }

                    finishResolve(true);
                };

                socket.onmessage = (event) => {
                    if (socket !== ws) return;
                    handleMessage(event.data);
                };

                socket.onclose = (event) => {
                    if (socket !== ws) return;

                    isConnected = false;
                    stopKeepalive();

                    if (!settled) {
                        finishReject(new Error('Connection closed before opening'));
                    }

                    // 4001 = this connection was replaced by a newer session
                    // with the same client identity. 4008 = the server rate
                    // limited this client. Reconnecting would fight the server.
                    if (event.code === 4001 || event.code === 4008) {
                        intentionalDisconnect = true;
                        if (eventCallbacks.onDisconnect) eventCallbacks.onDisconnect();
                        return;
                    }

                    if (isReconnecting || intentionalDisconnect) {
                        return;
                    }

                    if (roomCode && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                        isReconnecting = true;
                        if (eventCallbacks.onReconnecting) {
                            eventCallbacks.onReconnecting(reconnectAttempts + 1);
                        }
                        scheduleReconnect();
                    } else if (eventCallbacks.onDisconnect) {
                        eventCallbacks.onDisconnect();
                    }
                };

                socket.onerror = (error) => {
                    console.error('[OpenSync] WebSocket error:', error);
                    if (socket === ws && !isReconnecting && eventCallbacks.onError) {
                        eventCallbacks.onError(error);
                    }
                    if (socket === ws && !isConnected && !settled) {
                        finishReject(error);
                    }
                };

                timeoutId = setTimeout(() => {
                    if (socket === ws && !settled) {
                        try { socket.close(); } catch (error) {}
                        finishReject(new Error('Connection timeout'));
                    }
                }, WS_CONNECT_TIMEOUT);
            } catch (error) {
                finishReject(error);
            }
        });
    }

    function scheduleReconnect() {
        if (reconnectTimer) return;

        if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            isReconnecting = false;
            if (eventCallbacks.onReconnectFailed) eventCallbacks.onReconnectFailed();
            return;
        }

        reconnectAttempts++;
        const delay = Math.min(RECONNECT_DELAY * reconnectAttempts, 15000);

        reconnectTimer = setTimeout(async () => {
            reconnectTimer = null;

            if (intentionalDisconnect) return;

            // Render's free tier can take a few minutes to wake. A light health
            // ping during later reconnect attempts gives it a chance to boot
            // before we spend the full WebSocket timeout.
            if (reconnectAttempts >= 3) {
                await quickWake();
            }

            try {
                await connect(serverUrl, eventCallbacks);
                if (roomCode) {
                    joinRoom(roomCode, username);
                }
            } catch (error) {
                if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                    if (eventCallbacks.onReconnecting) {
                        eventCallbacks.onReconnecting(reconnectAttempts + 1);
                    }
                    scheduleReconnect();
                } else {
                    isReconnecting = false;
                    if (eventCallbacks.onReconnectFailed) eventCallbacks.onReconnectFailed();
                }
            }
        }, delay);
    }

    function handleMessage(data) {
        try {
            const message = JSON.parse(data);
            if (message.type !== 'PONG') {
                // Keep message logging out of the normal path.
            }

            switch (message.type) {
                case 'ROOM_CREATED':
                    roomCode = message.payload.roomCode;
                    if (eventCallbacks.onRoomCreated) eventCallbacks.onRoomCreated(message.payload);
                    break;

                case 'ROOM_JOINED':
                    roomCode = message.payload.roomCode;
                    if (eventCallbacks.onRoomJoined) eventCallbacks.onRoomJoined(message.payload);
                    break;

                case 'ROOM_ERROR':
                    if (eventCallbacks.onRoomError) eventCallbacks.onRoomError(message.payload);
                    break;

                case 'SYNC':
                    if (eventCallbacks.onSync) eventCallbacks.onSync(message.payload);
                    break;

                case 'PLAY':
                case 'PAUSE':
                case 'SEEK':
                case 'BUFFER':
                    if (eventCallbacks.onVideoControl) {
                        eventCallbacks.onVideoControl(message.type, message.payload);
                    }
                    break;

                case 'CHAT':
                    if (eventCallbacks.onChat) eventCallbacks.onChat(message.payload);
                    break;

                case 'USER_JOINED':
                    if (eventCallbacks.onUserJoined) eventCallbacks.onUserJoined(message.payload);
                    break;

                case 'USER_LEFT':
                    if (eventCallbacks.onUserLeft) eventCallbacks.onUserLeft(message.payload);
                    break;

                case 'HOST_CHANGED':
                    if (eventCallbacks.onHostChanged) eventCallbacks.onHostChanged(message.payload);
                    break;

                case 'ROOM_STATE':
                    if (eventCallbacks.onRoomState) eventCallbacks.onRoomState(message.payload);
                    break;

                case 'SYNC_REQUEST':
                    if (eventCallbacks.onSyncRequest) eventCallbacks.onSyncRequest(message.payload);
                    break;

                case 'URL_CHANGE':
                    if (eventCallbacks.onUrlChange) eventCallbacks.onUrlChange(message.payload);
                    break;

                case 'URL_CHANGE_ACCEPTED':
                    if (eventCallbacks.onUrlChangeAccepted) eventCallbacks.onUrlChangeAccepted(message.payload);
                    break;

                case 'ACTION_DENIED':
                    if (eventCallbacks.onActionDenied) eventCallbacks.onActionDenied(message.payload);
                    break;

                case 'FORCE_SYNC':
                    if (eventCallbacks.onForceSync) eventCallbacks.onForceSync(message.payload);
                    break;

                case 'ALL_READY':
                    if (eventCallbacks.onAllReady) eventCallbacks.onAllReady(message.payload);
                    break;

                case 'WAITING_FOR_OTHERS':
                    if (eventCallbacks.onWaitingForOthers) eventCallbacks.onWaitingForOthers(message.payload);
                    break;

                case 'PONG':
                    break;

                default:
                    break;
            }
        } catch (error) {
            console.error('[OpenSync] Failed to parse message:', error);
        }
    }

    function send(type, payload = {}) {
        if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
            return false;
        }

        try {
            ws.send(JSON.stringify({
                type,
                payload,
                timestamp: Date.now()
            }));
            return true;
        } catch (error) {
            console.warn('[OpenSync] Failed to send message:', error);
            return false;
        }
    }

    function sendUrlChange(url, currentTime = 0, platform = null) {
        return send('URL_CHANGE', { roomCode, url, currentTime, platform });
    }

    function sendVideoReady() {
        return send('VIDEO_READY', { roomCode });
    }

    function sendForceSync(currentTime) {
        return send('FORCE_SYNC', { roomCode, currentTime });
    }

    function createRoom(user, platform = null) {
        username = user || username;
        return send('CREATE_ROOM', { username, platform, clientId });
    }

    function joinRoom(code, user) {
        roomCode = code;
        username = user || username;
        return send('JOIN_ROOM', { roomCode: code, username, clientId });
    }

    function leaveRoom() {
        const result = send('LEAVE_ROOM', { roomCode });
        roomCode = null;
        return result;
    }

    function sendSync(state) {
        return send('SYNC', {
            roomCode,
            ...state
        });
    }

    function sendPlay(currentTime) {
        return send('PLAY', { roomCode, currentTime });
    }

    function sendPause(currentTime) {
        return send('PAUSE', { roomCode, currentTime });
    }

    function sendSeek(currentTime, isPlaying) {
        return send('SEEK', { roomCode, currentTime, isPlaying });
    }

    function sendBuffer(currentTime, isBuffering) {
        return send('BUFFER', { roomCode, currentTime, isBuffering });
    }

    function sendChat(text) {
        return send('CHAT', {
            roomCode,
            username,
            text
        });
    }

    function requestSync() {
        return send('SYNC_REQUEST', { roomCode });
    }

    function suspendForNavigation() {
        // Close without sending LEAVE_ROOM. The server should keep this client
        // in its reconnect grace period so a navigation/redirect can rejoin and
        // retain host status.
        intentionalDisconnect = true;
        isReconnecting = false;
        reconnectAttempts = 0;
        rejectPendingConnect(new Error('Navigation in progress'));

        stopKeepalive();

        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        const socket = ws;
        ws = null;

        if (socket) {
            try {
                socket.close(1000, 'Navigating');
            } catch (error) {
                // Ignore
            }
        }

        roomCode = null;
        isConnected = false;
    }

    function disconnect() {
        intentionalDisconnect = true;
        isReconnecting = false;
        reconnectAttempts = 0;
        rejectPendingConnect(new Error('Disconnected'));

        stopKeepalive();

        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }

        const socket = ws;
        ws = null;

        if (socket) {
            // Send LEAVE_ROOM while the socket is still open.
            if (socket.readyState === WebSocket.OPEN && roomCode) {
                try {
                    socket.send(JSON.stringify({
                        type: 'LEAVE_ROOM',
                        payload: { roomCode },
                        timestamp: Date.now()
                    }));
                } catch (error) {
                    // Ignore
                }
            }

            try {
                socket.close(1000, 'Client leave');
            } catch (error) {
                // Ignore
            }
        }

        roomCode = null;
        isConnected = false;
    }

    function setClientId(value) {
        clientId = typeof value === 'string' && value ? value : null;
    }

    function getStatus() {
        return {
            isConnected,
            roomCode,
            username,
            clientId,
            serverUrl
        };
    }

    return {
        wakeServer,
        normalizeServerUrl,
        connect,
        disconnect,
        suspendForNavigation,
        createRoom,
        joinRoom,
        leaveRoom,
        sendSync,
        sendPlay,
        sendPause,
        sendSeek,
        sendBuffer,
        sendChat,
        sendUrlChange,
        sendVideoReady,
        sendForceSync,
        requestSync,
        setClientId,
        getStatus
    };
})();

// Make available globally
window.OpenSyncWebSocketClient = OpenSyncWebSocketClient;
