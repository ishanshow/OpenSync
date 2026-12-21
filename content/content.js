// OpenSync Main Content Script
// Orchestrates video sync, WebSocket communication, and UI

(function () {
    'use strict';

    // Prevent multiple initializations
    if (window.OpenSyncContentInitialized) {
        console.log('[OpenSync] Content script already initialized in this frame');
        return;
    }
    window.OpenSyncContentInitialized = true;

    // Determine if we're in the main frame or an iframe
    const isMainFrame = window === window.top;
    const frameInfo = isMainFrame ? 'main frame' : 'iframe';

    // Run on any page with http/https/file protocol
    const isValidProtocol = window.location.protocol === 'http:' ||
        window.location.protocol === 'https:' ||
        window.location.protocol === 'file:';

    if (!isValidProtocol) {
        console.log('[OpenSync] Skipping - invalid protocol');
        return;
    }

    console.log(`[OpenSync] Content script loaded in ${frameInfo} on ${window.location.hostname}`);

    // State
    let isInitialized = false;
    let isConnected = false;
    let isHost = false;
    let roomCode = null;
    let roomPlatform = null;
    let clientId = null;
    let participantId = null;
    let tabId = null;
    let lastPlaybackBlockedAt = 0;
    let pendingJoinRequest = null;
    let pendingCreateRequest = null;
    let heartbeatTimer = null;
    let connectAttemptId = 0;
    let lastAllReadyAt = 0;
    let serverPendingSync = false;
    let lastWaitingStatus = '';
    let sessionEpoch = 0;
    const roomTimeoutIds = new Set();

    function scheduleRoomTimeout(callback, delay) {
        const epoch = sessionEpoch;
        const id = setTimeout(() => {
            roomTimeoutIds.delete(id);
            if (epoch !== sessionEpoch) return;
            callback();
        }, delay);
        roomTimeoutIds.add(id);
        return id;
    }

    function cancelRoomTimeouts() {
        sessionEpoch++;
        for (const id of roomTimeoutIds) {
            clearTimeout(id);
        }
        roomTimeoutIds.clear();
    }
    const _ADJ = ['Swift','Brave','Lucky','Cosmic','Bright','Cool','Calm','Happy','Zen','Bold','Chill','Witty','Vivid','Slick','Keen','Nifty','Snowy','Sunny','Misty','Lazy'];
    const _NOUN = ['Panda','Fox','Wolf','Hawk','Bear','Tiger','Eagle','Otter','Lynx','Raven','Koala','Falcon','Owl','Moose','Puma','Whale','Cobra','Bison','Heron','Mango'];
    function _friendlyName() { return _ADJ[Math.floor(Math.random()*_ADJ.length)] + _NOUN[Math.floor(Math.random()*_NOUN.length)]; }
    let username = _friendlyName();
    let serverUrl = OpenSyncProtocol.DEFAULT_SERVER_URL;
    let participantCount = 1;
    let currentPlatform = null; // Platform type: 'netflix', 'primevideo', 'hotstar'
    let roomVideoUrl = null; // URL of the content the room is synchronized to

    // Per-tab identity comes from the background script, not sessionStorage:
    // sessionStorage is copied into duplicated tabs and links opened with an
    // opener, which caused two tabs to fight over the same room session.
    const identityReady = isMainFrame && typeof browser !== 'undefined'
        ? browser.runtime.sendMessage({ type: 'GET_TAB_ID' })
            .then((identity) => {
                tabId = identity && identity.tabId != null ? identity.tabId : null;
                if (identity && identity.clientId) clientId = identity.clientId;
            })
            .catch(() => {
                tabId = null;
            })
        : Promise.resolve();

    if (!clientId) {
        try {
            clientId = 'local_' + crypto.randomUUID();
        } catch (e) {
            clientId = 'local_' + Date.now() + '_' + Math.random().toString(36).substring(2, 12);
        }
    }

    function redirectStorageKey(name) {
        return tabId != null ? `opensync_${name}_tab_${tabId}` : `opensync_${name}`;
    }

    function redirectArtifactKeys() {
        return [
            redirectStorageKey('redirect'),
            redirectStorageKey('just_switched_url'),
            redirectStorageKey('sync_time')
        ];
    }

    async function clearRedirectArtifacts() {
        await browser.storage.local.remove(redirectArtifactKeys()).catch(() => {});
    }

    // Throttle sync updates
    let lastPlayingState = null; // Track last known state to prevent redundant events
    let lastLocalActionTime = 0; // Track last local interaction to ignore incoming stale updates
    let isLocallyBuffering = false; // Track if we are buffering due to local action
    let sentBufferPause = false; // Track if our buffering paused the room
    const IGNORE_INCOMING_MS = 2000; // Ignore remote updates for 2s after local action
    const HEARTBEAT_INTERVAL = 8000;
    let lastKnownUrl = window.location.href; // Track URL for navigation sync
    let lastKnownContentId = null; // Track content ID to prevent infinite loops
    let isNavigation = false;

    // Global Mode: Cross-frame video sync
    let isGlobalMode = false; // Whether Global Mode is active
    let iframeVideoSource = null; // Reference to iframe window containing video
    let iframeVideoFrameId = null; // URL/ID of iframe with video
    let iframeVideoScore = -1;
    let hasLocalVideo = false; // Whether main frame has a video

    // Redirect/Navigation state - prevents race conditions during URL changes
    let isPendingRedirect = false; // True when we're about to redirect due to URL_CHANGE
    let isNavigatingAway = false; // True when WE changed the video (don't echo back)
    let pendingRedirectUrl = null; // The URL we're redirecting to
    let isReconnectingAfterRedirect = false; // Blocks re-redirect when reconnecting after a sync redirect

    // Video ready sync state - ensures all users are ready before playing
    let isWaitingForAllReady = false; // True when waiting for all users to be ready
    let pendingSyncTime = 0; // Time to sync to when all are ready

    function isKnownChildFrame(source) {
        try {
            return source != null && source !== window && Array.from(window.frames).includes(source);
        } catch (error) {
            return false;
        }
    }

    function iframeCandidateScore(state) {
        if (!state) return -1;

        const width = Number(state.videoWidth) || 0;
        const height = Number(state.videoHeight) || 0;
        const area = width * height;
        const duration = Number(state.duration) || 0;

        if (area < 200 * 100) return -1;

        // Wait until metadata has loaded. This filters most short ad/preview
        // videos, and the iframe re-announces itself after loadedmetadata.
        if (!duration || duration < 30) return -1;

        let score = area;
        if (duration > 60) score += 30000;
        if (duration > 300) score += 30000;
        if (state.isPlaying) score += 5000;

        return score;
    }

    // ============================================
    // GLOBAL MODE: Cross-Frame Video Communication
    // ============================================

    // Listen for messages from iframes (Global Mode)
    if (isMainFrame) {
        window.addEventListener('message', handleIframeMessage);
        console.log('[OpenSync] Main frame: listening for iframe video messages');
    }

    // ============================================
    // BRIDGE MODE: Listen for events from platform bridges (Hotstar, etc.)
    // ============================================
    
    // Listen for video events forwarded from platform bridges
    window.addEventListener('message', handleBridgeMessage);
    
    function handleBridgeMessage(event) {
        // A page bridge always posts to its own window. Rejecting messages from
        // other windows stops cross-origin ad iframes from injecting fake
        // playback events into the room.
        if (event.source !== window) return;

        const data = event.data || {};
        if (data.source !== 'OPENSYNC_BRIDGE') return;

        if (data.type === 'READY') {
            if (window.OpenSyncPlatformControllers && data.platform) {
                window.OpenSyncPlatformControllers.markBridgeReady(data.platform);
            }
            return;
        }

        if (data.type !== 'VIDEO_EVENT') return;

        const { event: videoEvent, payload } = data;

        if (!isConnected || !payload || !onRoomVideoPage()) return;
        if (typeof payload.currentTime !== 'number' || !Number.isFinite(payload.currentTime)) return;

        // Don't broadcast video events if we're navigating, redirect is pending, or waiting for all ready
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            console.log('[OpenSync] Skipping bridge event broadcast (navigation/loading in progress)');
            return;
        }

        console.log('[OpenSync] Bridge VIDEO_EVENT:', videoEvent, 'at', payload.currentTime.toFixed(2));

        lastLocalActionTime = Date.now();

        switch (videoEvent) {
            case 'play':
            case 'playing':
                if (lastPlayingState === true) return;
                lastPlayingState = true;
                console.log('[OpenSync] Bridge PLAY at', payload.currentTime.toFixed(2));
                OpenSyncWebSocketClient.sendPlay(payload.currentTime);
                break;

            case 'pause':
                if (lastPlayingState === false) return;
                lastPlayingState = false;
                console.log('[OpenSync] Bridge PAUSE at', payload.currentTime.toFixed(2));
                OpenSyncWebSocketClient.sendPause(payload.currentTime);
                break;

            case 'seek':
                const effectiveIsPlaying = payload.isPlaying || (lastPlayingState === true);
                console.log('[OpenSync] Bridge SEEK to', payload.currentTime.toFixed(2), 'isPlaying:', effectiveIsPlaying);
                OpenSyncWebSocketClient.sendSeek(payload.currentTime, effectiveIsPlaying);
                break;
        }
    }

    function handleIframeMessage(event) {
        // Only process messages from actual child frames with our protocol.
        if (event.data?.source !== 'OPENSYNC_IFRAME') return;
        if (!isKnownChildFrame(event.source)) return;
        if (event.source !== iframeVideoSource &&
            (event.data.type === 'VIDEO_EVENT' || event.data.type === 'STATE_RESPONSE')) {
            return;
        }

        const { type, frameId, state, event: videoEvent } = event.data;

        switch (type) {
            case 'VIDEO_FOUND': {
                const score = iframeCandidateScore(state);
                console.log('[OpenSync] VIDEO_FOUND from iframe:', frameId, 'score:', score);

                if (score < 0) return;

                // A real video in the main frame is always preferred over a
                // random embedded/iframe video.
                if (hasLocalVideo || OpenSyncVideoController.isAvailable()) {
                    return;
                }

                // Keep the existing candidate unless the new one is clearly
                // better (larger video / longer content).
                if (iframeVideoSource && score <= iframeVideoScore + 20000) {
                    return;
                }

                iframeVideoSource = event.source;
                iframeVideoFrameId = frameId;
                iframeVideoScore = score;

                if (isGlobalMode && isMainFrame) {
                    OpenSyncOverlay.addSystemMessage('Video detected in embedded player');
                }

                if (!hasLocalVideo && !OpenSyncVideoController.isAvailable()) {
                    console.log('[OpenSync] No local video, using iframe video for sync');
                    isGlobalMode = true;
                }
                break;
            }

            case 'PLAYBACK_BLOCKED':
                // The iframe cannot be user-activated from the parent window.
                if (event.source === iframeVideoSource && isMainFrame) {
                    OpenSyncOverlay.addSystemMessage('Autoplay was blocked. Click play in the embedded player.');
                }
                break;

            case 'VIDEO_EVENT':
                // Relay iframe video events to the sync server
                if (!isConnected || !isGlobalMode) return;
                if (event.source !== iframeVideoSource) return;

                console.log('[OpenSync] VIDEO_EVENT from iframe:', videoEvent, state?.currentTime?.toFixed(2));
                handleIframeVideoEvent(videoEvent, state);
                break;

            case 'STATE_RESPONSE':
                // Handle state response from iframe (for sync requests)
                console.log('[OpenSync] STATE_RESPONSE from iframe:', state);
                if (event.source === iframeVideoSource && state && isConnected) {
                    handleIframeStateResponse(state);
                }
                break;
        }
    }

    // Handle video events forwarded from iframe
    function handleIframeVideoEvent(eventType, state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        if (typeof state.currentTime !== 'number' || !Number.isFinite(state.currentTime)) return;
        
        // Don't broadcast video events if we're navigating, redirect is pending, or waiting for all ready
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            console.log('[OpenSync] Skipping iframe event broadcast (navigation/loading in progress)');
            return;
        }

        lastLocalActionTime = Date.now();

        switch (eventType) {
            case 'play':
                if (lastPlayingState === true) return;
                lastPlayingState = true;
                console.log('[OpenSync] Iframe PLAY at', state.currentTime?.toFixed(2));
                OpenSyncWebSocketClient.sendPlay(state.currentTime);
                break;

            case 'pause':
                if (lastPlayingState === false) return;
                lastPlayingState = false;
                console.log('[OpenSync] Iframe PAUSE at', state.currentTime?.toFixed(2));
                OpenSyncWebSocketClient.sendPause(state.currentTime);
                break;

            case 'seek':
                const effectiveIsPlaying = state.isPlaying || (lastPlayingState === true);
                console.log('[OpenSync] Iframe SEEK to', state.currentTime?.toFixed(2), 'isPlaying:', effectiveIsPlaying);
                OpenSyncWebSocketClient.sendSeek(state.currentTime, effectiveIsPlaying);
                break;
        }
    }

    // Handle state response from iframe for sync requests
    function handleIframeStateResponse(state) {
        if (!isHost) return;

        console.log('[OpenSync] Responding to sync request with iframe state:', state);
        OpenSyncWebSocketClient.sendSync({
            currentTime: state.currentTime,
            isPlaying: state.isPlaying,
            playbackRate: state.playbackRate || 1
        });
    }

    // Send command to iframe video
    function sendCommandToIframe(type, payload = {}) {
        if (!iframeVideoSource) {
            console.warn('[OpenSync] Cannot send command: no iframe video source');
            return false;
        }

        try {
            iframeVideoSource.postMessage({
                source: 'OPENSYNC_MAIN',
                type: type,
                ...payload
            }, '*');
            console.log('[OpenSync] Sent', type, 'command to iframe');
            return true;
        } catch (e) {
            console.error('[OpenSync] Failed to send command to iframe:', e);
            return false;
        }
    }

    // Request state from iframe video
    function requestIframeState() {
        if (!iframeVideoSource) return;
        sendCommandToIframe('GET_STATE');
    }

    // ============================================
    // END GLOBAL MODE
    // ============================================

    // Extract content/video ID from URL based on platform
    // This is critical to prevent infinite refresh loops
    function getContentIdFromUrl(url, platform) {
        try {
            const urlObj = new URL(url);
            const hostname = urlObj.hostname.toLowerCase();
            const pathname = urlObj.pathname;

            // Auto-detect platform if not provided
            if (!platform) {
                if (hostname.includes('youtube') || hostname.includes('youtu.be')) {
                    platform = 'youtube';
                } else if (hostname.includes('netflix')) {
                    platform = 'netflix';
                } else if (hostname.includes('primevideo') || hostname.includes('amazon')) {
                    platform = 'primevideo';
                } else if (hostname.includes('hotstar')) {
                    platform = 'hotstar';
                }
            }

            switch (platform) {
                case 'youtube':
                    // YouTube: v=VIDEO_ID or /watch?v=VIDEO_ID or youtu.be/VIDEO_ID
                    const vParam = urlObj.searchParams.get('v');
                    if (vParam) return `yt:${vParam}`;
                    // Short URL format
                    if (hostname.includes('youtu.be')) {
                        const pathId = pathname.split('/')[1];
                        if (pathId) return `yt:${pathId}`;
                    }
                    // YouTube Shorts
                    const shortsMatch = pathname.match(/^\/shorts\/([\w-]+)/);
                    if (shortsMatch) return `yt:${shortsMatch[1]}`;
                    return null;

                case 'netflix':
                    // Netflix: /watch/VIDEO_ID or /title/VIDEO_ID
                    const netflixMatch = pathname.match(/\/(watch|title)\/(\d+)/);
                    if (netflixMatch) return `nf:${netflixMatch[2]}`;
                    return null;

                case 'primevideo':
                    // Prime Video: /detail/ASIN or /dp/ASIN or /gp/video/detail/ASIN
                    // ASINs are 10 character alphanumeric
                    const primeMatch = pathname.match(/\/(detail|dp|gp\/video\/detail)\/([A-Z0-9]{10})/i);
                    if (primeMatch) return `pv:${primeMatch[2]}`;
                    // Also check for ref in URL which sometimes contains ASIN
                    const refMatch = pathname.match(/\/([A-Z0-9]{10})\//i);
                    if (refMatch) return `pv:${refMatch[1]}`;
                    return null;

                case 'hotstar':
                    // Hotstar: Last segment is usually content ID (numeric)
                    // e.g., /in/movies/movie-name/1234567890 or /in/shows/.../1234567890
                    const segments = pathname.split('/').filter(s => s);
                    const lastSegment = segments[segments.length - 1];
                    // Check if it's a numeric ID (Hotstar content IDs are long numbers)
                    if (lastSegment && /^\d{8,}$/.test(lastSegment)) {
                        return `hs:${lastSegment}`;
                    }
                    // Sometimes the ID is in a different position for shows
                    for (let i = segments.length - 1; i >= 0; i--) {
                        if (/^\d{8,}$/.test(segments[i])) {
                            return `hs:${segments[i]}`;
                        }
                    }
                    return null;

                default:
                    // Generic: include the hostname so identical paths on
                    // different sites are not treated as the same content.
                    return `gen:${hostname}${pathname}`;
            }
        } catch (e) {
            console.error('[OpenSync] Error extracting content ID:', e);
            return null;
        }
    }

    // Check if two URLs point to the same content
    function isSameContent(url1, url2, platform) {
        const id1 = getContentIdFromUrl(url1, platform);
        const id2 = getContentIdFromUrl(url2, platform);
        
        // If we can't extract IDs, compare origin and path so cross-origin
        // pages with the same pathname are never treated as the same video.
        if (!id1 || !id2) {
            try {
                const u1 = new URL(url1);
                const u2 = new URL(url2);
                return u1.origin === u2.origin && u1.pathname === u2.pathname;
            } catch (e) {
                return url1 === url2;
            }
        }
        
        return id1 === id2;
    }

    // Initialize when video is available
    async function init() {
        if (isInitialized) return;

        await identityReady;
        OpenSyncWebSocketClient.setClientId(clientId);
        console.log('[OpenSync] Tab identity:', { tabId });

        console.log(`[OpenSync] Initializing video controller in ${frameInfo}...`);

        // Check if we have a video element
        // Pass the platform so the bridge gets injected
        const hasVideo = OpenSyncVideoController.init({
            onPlay: handleLocalPlay,
            onPause: handleLocalPause,
            onSeek: handleLocalSeek,
            onBuffer: handleLocalBuffer,
            onPlaying: handleLocalPlaying,
            onPlaybackBlocked: handlePlaybackBlocked
        }, currentPlatform);

        hasLocalVideo = hasVideo;

        if (hasVideo || isMainFrame) {
            if (hasVideo) {
                console.log(`[OpenSync] Video detected in ${frameInfo}, ready for sync`);
            } else {
                console.log(`[OpenSync] Running in Main Frame (Navigation Controller)`);
            }

            // Initialize content ID tracking
            lastKnownContentId = getContentIdFromUrl(window.location.href, currentPlatform);
            console.log('[OpenSync] Initial content ID:', lastKnownContentId);

            // Auto-detect navigation (SPA) in the main frame only.
            if (isMainFrame) {
                setInterval(checkUrl, 1000);

                if (!heartbeatTimer) {
                    heartbeatTimer = setInterval(sendHeartbeatSync, HEARTBEAT_INTERVAL);
                }
            }

            isInitialized = true;

            if (isMainFrame) {
                await restoreStoredSession();
            }
        } else {
            console.log(`[OpenSync] No video yet in ${frameInfo}, controller will keep looking...`);
        }
    }

    async function restoreStoredSession() {
        try {
            const redirectKey = redirectStorageKey('redirect');
            const justSwitchedKey = redirectStorageKey('just_switched_url');
            const syncTimeKey = redirectStorageKey('sync_time');

            const stored = await browser.storage.local.get([
                'opensync_room',
                redirectKey,
                justSwitchedKey,
                syncTimeKey
            ]);

            const redirectTimestamp = stored[redirectKey];
            const isRedirectFresh = typeof redirectTimestamp === 'number'
                ? (Date.now() - redirectTimestamp < 30000)
                : redirectTimestamp === true;
            const isRedirectingForSync = !!redirectTimestamp && isRedirectFresh;

            // Consume only this tab's redirect marker.
            if (redirectTimestamp) {
                await browser.storage.local.remove([redirectKey]);
            }

            const roomData = stored.opensync_room;

            if (!roomData) {
                if (redirectTimestamp || stored[justSwitchedKey]) {
                    await browser.storage.local.remove([justSwitchedKey, syncTimeKey]);
                }
                return;
            }

            const roomAge = Date.now() - (roomData.savedAt || 0);
            if (roomData.savedAt && roomAge > 6 * 60 * 60 * 1000) {
                console.log('[OpenSync] Stored room session is stale, clearing');
                await browser.storage.local.remove(['opensync_room', ...redirectArtifactKeys()]);
                return;
            }

            // A normal load must belong to the same background-identified tab.
            // A fresh sync redirect is allowed to claim the session because it
            // is the same browsing context navigating cross-origin.
            const ownerMatches = roomData.tabId != null && roomData.tabId === tabId;
            const legacyRedirectClaim = isRedirectingForSync && !roomData.tabId;

            if (!ownerMatches && !legacyRedirectClaim && !isRedirectingForSync) {
                console.log('[OpenSync] Stored session belongs to a different tab, skipping reconnect');
                return;
            }

            if (isRedirectingForSync) {
                console.log('[OpenSync] Loaded via sync redirect, adhering to room.');
                isNavigation = false;
                isReconnectingAfterRedirect = true;

                roomData.tabId = tabId;
                if (!roomData.clientId) roomData.clientId = clientId;
                roomData.savedAt = Date.now();
                roomData.lastUrl = window.location.href;
                await browser.storage.local.set({ opensync_room: roomData });
            } else if (roomData.tabId !== tabId) {
                roomData.tabId = tabId;
                if (!roomData.clientId) roomData.clientId = clientId;
                roomData.savedAt = Date.now();
                await browser.storage.local.set({ opensync_room: roomData });
            }

            // Detect a deliberate in-tab navigation (including a full reload to
            // another video) before joining. This is the case that used to snap
            // users back to the room's old URL.
            if (!isRedirectingForSync && roomData.lastUrl &&
                !isSameContent(roomData.lastUrl, window.location.href, currentPlatform)) {
                console.log('[OpenSync] Detected local navigation, will update the room URL');
                isNavigation = true;
            }

            console.log('[OpenSync] Found session token, reconnecting:', roomData.roomCode);

            serverUrl = roomData.serverUrl || serverUrl;
            username = roomData.username || username;

            // Keep the client identity that owns the server-side session. The
            // background tab identity is only an ownership guard for the tab.
            clientId = roomData.clientId || clientId;
            OpenSyncWebSocketClient.setClientId(clientId);

            roomPlatform = roomData.platform || null;

            // The room's platform is authoritative for the session. Global Mode
            // is site-agnostic; other platforms only apply when the current page
            // actually matches, so a cross-platform redirect does not load the
            // source site's bridge on the target page.
            if (roomPlatform === 'global') {
                currentPlatform = 'global';
                isGlobalMode = true;
                OpenSyncVideoController.setPlatform(currentPlatform);
            } else if (roomPlatform && (!currentPlatform || currentPlatform === roomPlatform)) {
                currentPlatform = roomPlatform;
                OpenSyncVideoController.setPlatform(currentPlatform);
            }

            const connected = await connectToServer(serverUrl);
            if (!connected) {
                console.log('[OpenSync] Failed to reconnect to server, clearing session');
                await browser.storage.local.remove(['opensync_room', ...redirectArtifactKeys()]);
                try {
                    browser.runtime.sendMessage({ type: 'ROOM_DISCONNECTED' }).catch(() => {});
                } catch (e) {}
                return;
            }

            console.log('[OpenSync] Rejoining room:', roomData.roomCode);
            OpenSyncWebSocketClient.joinRoom(roomData.roomCode, username);

            let waitedForJoin = 0;
            while (!roomCode && waitedForJoin < 3000) {
                await new Promise(resolve => setTimeout(resolve, 100));
                waitedForJoin += 100;
            }

            if (roomCode) {
                try {
                    browser.runtime.sendMessage({
                        type: 'SET_ROOM',
                        room: {
                            code: roomCode,
                            participants: participantCount,
                            isHost: isHost,
                            platform: roomPlatform || currentPlatform,
                            tabId
                        }
                    }).catch(() => {});
                } catch (e) {}

                if (stored[justSwitchedKey]) {
                    await browser.storage.local.remove([justSwitchedKey, syncTimeKey]);
                    console.log('[OpenSync] Detected redirect, waiting for video to load...');

                    // Only wait for an ALL_READY handshake when the server
                    // actually has a pending URL transition. A normal join that
                    // redirected to the room's existing video has no pending
                    // sync, and waiting here would block sync for 20 seconds.
                    if (serverPendingSync && (!lastAllReadyAt || Date.now() - lastAllReadyAt > 5000)) {
                        isWaitingForAllReady = true;

                        if (isMainFrame) {
                            OpenSyncOverlay.updateStatus('Loading...');
                            OpenSyncOverlay.addSystemMessage('Video loading...');
                        }

                        scheduleVideoReadySignal();
                    } else if (!serverPendingSync) {
                        isWaitingForAllReady = false;
                        isNavigatingAway = false;
                    }
                } else if (stored[justSwitchedKey] === undefined && isRedirectingForSync) {
                    // Older redirect artifacts used global keys. Clear them too.
                    await browser.storage.local.remove(['opensync_just_switched_url', 'opensync_sync_time']);
                }

                // The redirect completed. Reset the per-origin loop guard so a
                // later host-driven video change can redirect this tab again.
                try { sessionStorage.removeItem('opensync_redirect_count'); } catch (error) {}
            } else {
                console.log('[OpenSync] Failed to rejoin room, clearing session');
                await browser.storage.local.remove(['opensync_room', ...redirectArtifactKeys()]);
                try {
                    browser.runtime.sendMessage({ type: 'ROOM_DISCONNECTED' }).catch(() => {});
                } catch (e) {}
            }
        } catch (error) {
            console.error('[OpenSync] Session restore error:', error);
        }
    }

    function scheduleVideoReadySignal(delayMs = null) {
        const delay = delayMs != null
            ? delayMs
            : ((currentPlatform === 'netflix' || currentPlatform === 'primevideo' || currentPlatform === 'hotstar') ? 4000 : 2000);
        const MAX_READY_POLLS = 40; // 20 seconds, matches client waiting safety timeout

        scheduleRoomTimeout(() => {
            const video = document.querySelector('video');
            if (!video) {
                sendVideoReadySignal();
                return;
            }

            const checkVideoReady = (attempt = 0) => {
                if (!isConnected) return;
                if (video.readyState >= 2 || attempt >= MAX_READY_POLLS) {
                    sendVideoReadySignal();
                } else {
                    scheduleRoomTimeout(() => checkVideoReady(attempt + 1), 500);
                }
            };

            checkVideoReady();
        }, delay);
    }

    // Handle local video events
    function handleLocalPlay(state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            console.log('[OpenSync] Skipping PLAY broadcast (navigation/loading in progress)');
            return;
        }

        if (lastPlayingState === true) return;
        lastPlayingState = true;
        lastLocalActionTime = Date.now();

        console.log('[OpenSync] Sending PLAY to server at', state.currentTime.toFixed(2));
        OpenSyncWebSocketClient.sendPlay(state.currentTime);
    }

    function handleLocalPause(state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            console.log('[OpenSync] Skipping PAUSE broadcast (navigation/loading in progress)');
            return;
        }

        if (lastPlayingState === false) return;
        lastPlayingState = false;
        lastLocalActionTime = Date.now();

        console.log('[OpenSync] Sending PAUSE to server at', state.currentTime.toFixed(2));
        OpenSyncWebSocketClient.sendPause(state.currentTime);
    }

    function handleLocalSeek(state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        
        // Don't broadcast video events if we're navigating, redirect is pending, or waiting for all ready
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            console.log('[OpenSync] Skipping SEEK broadcast (navigation/loading in progress)');
            return;
        }

        lastLocalActionTime = Date.now();
        isLocallyBuffering = false; // Reset

        // Robustness: fall back to lastPlayingState to handle race conditions
        const effectiveIsPlaying = state.isPlaying || (lastPlayingState === true);

        console.log('[OpenSync] Sending SEEK ... isPlaying:', effectiveIsPlaying);
        OpenSyncWebSocketClient.sendSeek(state.currentTime, effectiveIsPlaying);
    }

    function handleLocalBuffer(state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        
        // Don't broadcast video events if we're navigating, redirect is pending, or waiting for all ready
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            return;
        }

        // If we recently interacted, keep priority during buffering
        if (Date.now() - lastLocalActionTime < IGNORE_INCOMING_MS) {
            isLocallyBuffering = true;
            lastLocalActionTime = Date.now(); // Keep lock active
        }

        console.log('[OpenSync] Buffering...');
        // Send BUFFER=true to pause others
        sentBufferPause = true;
        OpenSyncWebSocketClient.sendBuffer(state.currentTime, true);
    }

    function handleLocalPlaying(state) {
        if (!isConnected || !state || !onRoomVideoPage()) return;
        
        // Don't broadcast video events if we're navigating, redirect is pending, or waiting for all ready
        if (isNavigatingAway || isPendingRedirect || isWaitingForAllReady) {
            return;
        }

        // If we finished buffering from a local action, extend the lock
        if (isLocallyBuffering) {
            isLocallyBuffering = false;
            lastLocalActionTime = Date.now(); // Extend lock now that we are playing
            console.log('[OpenSync] Local buffering finished, extending priority lock');
        }

        // A normal local play already announces itself via the 'play' event.
        if (!sentBufferPause && lastPlayingState === true) {
            return;
        }

        // Resume others when we are playing again
        sentBufferPause = false;
        lastPlayingState = true;
        console.log('[OpenSync] Resumed playing, sending PLAY');
        // We use sendPlay instead of sendBuffer(false) to ensure playback resumes
        OpenSyncWebSocketClient.sendPlay(state.currentTime);
    }

    // Connect to sync server (wakes it from cold start if needed)
    async function connectToServer(url) {
        serverUrl = url || serverUrl;
        OpenSyncWebSocketClient.setClientId(clientId);
        const attemptId = ++connectAttemptId;
        let initialAttempt = true;

        const callbacks = {
            onConnect: () => {
                console.log('[OpenSync] Connected to server!');
                isConnected = true;
            },
            onDisconnect: () => {
                if (initialAttempt) return;
                console.log('[OpenSync] Disconnected from server');
                isConnected = false;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Disconnected');
                }
            },
            onReconnecting: (attempt) => {
                console.log('[OpenSync] Reconnecting... attempt', attempt);
                isConnected = false;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Reconnecting (' + attempt + ')...');
                }
            },
            onReconnected: () => {
                console.log('[OpenSync] Reconnected to server!');
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Syncing');
                    OpenSyncOverlay.addSystemMessage('Reconnected!');
                }
            },
            onReconnectFailed: () => {
                console.log('[OpenSync] All reconnection attempts failed');
                isConnected = false;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Disconnected');
                    if (!isInRedirectMode) {
                        try {
                            browser.runtime.sendMessage({ type: 'ROOM_DISCONNECTED' }).catch(() => { });
                        } catch (e) { }
                    }
                }
            },
            onError: (error) => {
                if (initialAttempt) return;
                console.error('[OpenSync] Connection error:', error);
            },
            onRoomCreated: handleRoomCreated,
            onRoomJoined: handleRoomJoined,
            onRoomError: handleRoomError,
            onVideoControl: handleRemoteVideoControl,
            onSync: handleRemoteSync,
            onChat: handleChatMessage,
            onUserJoined: handleUserJoined,
            onUserLeft: handleUserLeft,
            onHostChanged: handleHostChanged,
            onRoomState: handleRoomState,
            onSyncRequest: handleSyncRequest,
            onUrlChange: handleRemoteUrlChange,
            onUrlChangeAccepted: handleUrlChangeAccepted,
            onActionDenied: handleActionDenied,
            onForceSync: handleRemoteForceSync,
            onAllReady: handleAllReady,
            onWaitingForOthers: handleWaitingForOthers
        };

        const WAKE_START_GRACE_MS = 1200;
        const WAKE_TOTAL_TIMEOUT_MS = 20000;
        const wakeCancelToken = { cancelled: false };
        let wakeSettled = false;
        let wakeResult = 'pending';

        const wakePromise = OpenSyncWebSocketClient.wakeServer((status, attempt) => {
            if (!isMainFrame || isConnected || attemptId !== connectAttemptId) return;
            if (status === 'waking' && attempt > 1) {
                OpenSyncOverlay.updateStatus('Waking server...');
                if (attempt === 2) {
                    OpenSyncOverlay.addSystemMessage('Server is waking up, please wait...');
                }
            } else if (status === 'ready') {
                OpenSyncOverlay.updateStatus('Connecting...');
            }
        }, wakeCancelToken);
        const wakeTracked = wakePromise.then(
            () => {
                wakeSettled = true;
                wakeResult = 'ready';
                return true;
            },
            (error) => {
                wakeSettled = true;
                wakeResult = 'failed';
                throw error;
            }
        );
        wakeTracked.catch(() => {});

        function waitForWake(ms) {
            if (wakeSettled) return Promise.resolve(wakeResult);
            return new Promise((resolve) => {
                let done = false;
                const timer = setTimeout(() => {
                    if (done) return;
                    done = true;
                    resolve('pending');
                }, ms);
                wakeTracked.then(
                    () => {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        resolve('ready');
                    },
                    () => {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        resolve('failed');
                    }
                );
            });
        }

        try {
            console.log('[OpenSync] Connecting to server:', serverUrl);

            if (isMainFrame) {
                OpenSyncOverlay.updateStatus('Connecting...');
            }

            const startedAt = Date.now();
            const wakeState = await waitForWake(WAKE_START_GRACE_MS);
            if (attemptId !== connectAttemptId) {
                wakeCancelToken.cancelled = true;
                return false;
            }

            if (wakeState === 'ready') {
                await OpenSyncWebSocketClient.connect(serverUrl, callbacks);
            } else if (wakeState === 'failed') {
                console.warn('[OpenSync] Server wake skipped, connecting directly');
                await OpenSyncWebSocketClient.connect(serverUrl, callbacks);
            } else {
                // Server is still waking (or the page blocks the health fetch).
                // Try the WebSocket now instead of waiting for the health poll
                // to succeed, and supersede the attempt as soon as the wake
                // request reports the server is ready.
                const firstAttempt = OpenSyncWebSocketClient.connect(serverUrl, callbacks);
                const firstOutcome = await Promise.race([
                    firstAttempt.then(
                        () => ({ type: 'connected' }),
                        (error) => ({ type: 'error', error })
                    ),
                    wakeTracked.then(
                        () => ({ type: 'wake-ready' }),
                        () => ({ type: 'wake-failed' })
                    )
                ]);

                if (attemptId !== connectAttemptId) {
                    wakeCancelToken.cancelled = true;
                    return false;
                }

                if (firstOutcome.type === 'wake-ready') {
                    // Supersede a still-pending handshake with a fresh attempt
                    // now that the server is confirmed awake.
                    await OpenSyncWebSocketClient.connect(serverUrl, callbacks);
                } else if (firstOutcome.type === 'wake-failed') {
                    await firstAttempt;
                } else if (firstOutcome.type === 'error') {
                    if (!wakeSettled) {
                        if (isMainFrame) OpenSyncOverlay.updateStatus('Waking server...');
                        const remaining = Math.max(0, WAKE_TOTAL_TIMEOUT_MS - (Date.now() - startedAt));
                        const nextWakeState = await waitForWake(remaining);
                        if (attemptId !== connectAttemptId) {
                            wakeCancelToken.cancelled = true;
                            return false;
                        }
                        if (nextWakeState !== 'ready') {
                            throw firstOutcome.error;
                        }
                        await OpenSyncWebSocketClient.connect(serverUrl, callbacks);
                    } else if (wakeResult === 'ready') {
                        await OpenSyncWebSocketClient.connect(serverUrl, callbacks);
                    } else {
                        throw firstOutcome.error;
                    }
                }
            }

            wakeCancelToken.cancelled = true;
            if (attemptId !== connectAttemptId) {
                return false;
            }

            initialAttempt = false;
            return true;
        } catch (error) {
            wakeCancelToken.cancelled = true;
            console.warn('[OpenSync] Failed to connect:', error);
            if (attemptId === connectAttemptId) {
                isConnected = false;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Disconnected');
                }
            }
            return false;
        }
    }

    // Room event handlers
    async function persistRoomSession(lastUrl = window.location.href) {
        if (!roomCode) return;

        try {
            await browser.storage.local.set({
                opensync_room: {
                    roomCode,
                    username,
                    serverUrl,
                    platform: roomPlatform || currentPlatform,
                    tabId,
                    clientId,
                    lastUrl,
                    savedAt: Date.now()
                }
            });
        } catch (error) {
            console.warn('[OpenSync] Failed to save session:', error);
        }
    }

    async function handleRoomCreated(payload) {
        roomCode = payload.roomCode;
        participantId = payload.participantId || null;
        roomPlatform = payload.platform || currentPlatform;
        roomVideoUrl = window.location.href;
        lastAllReadyAt = 0;
        isHost = true;
        participantCount = 1;
        serverPendingSync = false;
        lastWaitingStatus = '';

        console.log('[OpenSync] Room created:', roomCode);

        resolvePendingCreate({
            success: true,
            roomCode,
            platform: roomPlatform || currentPlatform,
            isHost: true
        });

        // Initialize content tracking
        lastKnownContentId = getContentIdFromUrl(window.location.href, currentPlatform);

        await persistRoomSession();

        // Send current URL and video time to server so joining users can be redirected and synced
        if (isConnected) {
            // Get current video time to include with URL
            const state = OpenSyncVideoController.getState();
            const currentTime = state?.currentTime || 0;
            
            console.log('[OpenSync] Sending initial URL with time:', currentTime.toFixed(2));
            OpenSyncWebSocketClient.sendUrlChange(window.location.href, currentTime, roomPlatform || currentPlatform);
            
            // Also send video state for sync
            if (state) {
                OpenSyncWebSocketClient.sendSync({
                    currentTime: state.currentTime,
                    isPlaying: state.isPlaying,
                    playbackRate: state.playbackRate || 1
                });
            }
        }

        // Only create overlay in main frame
        if (isMainFrame) {
            OpenSyncOverlay.create({
                onChatSend: (text) => {
                    OpenSyncWebSocketClient.sendChat(text);
                    OpenSyncOverlay.addChatMessage(username, text, true);
                },
                onForceSync: handleForceSync
            });
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
            OpenSyncOverlay.updateStatus('Syncing');
            OpenSyncOverlay.addSystemMessage('Room created! Share the code to invite others.');
        }
    }

    // Handle Force Sync button click
    function handleForceSync() {
        if (!onRoomVideoPage()) {
            if (isMainFrame) {
                OpenSyncOverlay.addSystemMessage('Open the room video before forcing a sync.');
                if (roomVideoUrl) showOpenRoomLink(roomVideoUrl);
            }
            return;
        }

        // Global Mode: Request state from iframe first
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            console.log('[OpenSync] Force Sync: Requesting state from iframe (Global Mode)');
            
            // Set up a one-time listener for the state response
            const handleForceSyncResponse = (event) => {
                if (event.data?.source !== 'OPENSYNC_IFRAME' || event.data.type !== 'STATE_RESPONSE') return;
                if (!isKnownChildFrame(event.source)) return;
                if (iframeVideoSource && event.source !== iframeVideoSource) return;
                
                window.removeEventListener('message', handleForceSyncResponse);
                
                const state = event.data.state;
                if (!state || !isConnected) {
                    if (isMainFrame) {
                        OpenSyncOverlay.addSystemMessage('Error: No video state available');
                    }
                    return;
                }
                
                console.log('[OpenSync] Force Sync with iframe state at', state.currentTime?.toFixed(2));
                OpenSyncWebSocketClient.sendForceSync(state.currentTime);
                
                if (isMainFrame) {
                    OpenSyncOverlay.addSystemMessage(`Force syncing all users to ${state.currentTime?.toFixed(1)}s...`);
                }
            };
            
            window.addEventListener('message', handleForceSyncResponse);
            requestIframeState();
            
            // Timeout fallback
            scheduleRoomTimeout(() => {
                window.removeEventListener('message', handleForceSyncResponse);
            }, 2000);
            return;
        }

        // Force re-detection of video element before getting state
        // This ensures we have the correct video for streaming platforms
        if (currentPlatform) {
            OpenSyncVideoController.redetect(currentPlatform);
        }

        // Small delay to let redetection complete
        scheduleRoomTimeout(() => {
            const state = OpenSyncVideoController.getState();
            if (!state || !isConnected) {
                console.warn('[OpenSync] Cannot force sync: no video or not connected');
                if (isMainFrame) {
                    OpenSyncOverlay.addSystemMessage('Error: No video found to sync');
                }
                return;
            }

            // Sanity check - if duration is available, time should be less than duration
            if (state.duration && state.currentTime > state.duration) {
                console.warn('[OpenSync] Invalid time detected, currentTime > duration');
                if (isMainFrame) {
                    OpenSyncOverlay.addSystemMessage('Error: Invalid video state');
                }
                return;
            }

            console.log('[OpenSync] Initiating Force Sync at', state.currentTime.toFixed(2), 'duration:', state.duration?.toFixed(0));

            // Send force sync command to all users
            OpenSyncWebSocketClient.sendForceSync(state.currentTime);

            // Show feedback
            if (isMainFrame) {
                OpenSyncOverlay.addSystemMessage(`Force syncing all users to ${state.currentTime.toFixed(1)}s...`);
            }
        }, 100);
    }

    function resolvePendingJoin(result) {
        if (!pendingJoinRequest) return;

        const request = pendingJoinRequest;
        pendingJoinRequest = null;

        if (request.timer) clearTimeout(request.timer);

        try {
            request.sendResponse(result);
        } catch (error) {
            // The popup may already be gone.
        }
    }

    function resolvePendingCreate(result) {
        if (!pendingCreateRequest) return;

        const request = pendingCreateRequest;
        pendingCreateRequest = null;

        if (request.timer) clearTimeout(request.timer);

        try {
            request.sendResponse(result);
        } catch (error) {
            // The popup may already be gone.
        }
    }

    function canAutoRedirectTo(targetUrl) {
        try {
            const target = new URL(targetUrl);
            const current = new URL(window.location.href);

            if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
            if (target.origin === current.origin) return true;

            const platform = roomPlatform || currentPlatform;
            if (!platform || platform === 'global') return false;

            return !!(
                window.OpenSyncPlatformControllers &&
                window.OpenSyncPlatformControllers.isUrlAllowedForPlatform(platform, target.href)
            );
        } catch (error) {
            return false;
        }
    }

    function showOpenRoomLink(url) {
        if (!isMainFrame) return;

        try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;

            const platformName = getPlatformDisplayName(parsed.hostname);
            OpenSyncOverlay.addSystemMessage(
                `Room is on ${platformName}. <a href="${parsed.href}" target="_blank" style="color: #4CAF50; text-decoration: underline;">Open video</a>`
            );
        } catch (error) {
            // Ignore invalid URLs.
        }
    }

    async function broadcastLocalUrlChange(syncTime = 0) {
        if (!isConnected) return;

        if (!isHost) {
            console.log('[OpenSync] Ignoring local URL change: not the host');
            if (isMainFrame) {
                OpenSyncOverlay.addSystemMessage('Only the host can change the video.');
                if (roomVideoUrl) showOpenRoomLink(roomVideoUrl);
            }
            return;
        }

        if (currentPlatform) {
            roomPlatform = currentPlatform;
        }

        const time = Number.isFinite(syncTime) ? syncTime : 0;

        cancelRoomTimeouts();
        serverPendingSync = participantCount > 1;
        lastWaitingStatus = '';
        roomVideoUrl = window.location.href;
        lastAllReadyAt = 0;

        isNavigatingAway = true;
        lastKnownUrl = window.location.href;
        lastKnownContentId = getContentIdFromUrl(window.location.href, currentPlatform);

        if (participantCount > 1) {
            isWaitingForAllReady = true;
            pendingSyncTime = time;
        }

        try {
            OpenSyncVideoController.pause();
        } catch (error) {}

        OpenSyncWebSocketClient.sendUrlChange(window.location.href, time, currentPlatform);
        await persistRoomSession();

        if (isMainFrame) {
            OpenSyncOverlay.addSystemMessage('Video changed - waiting for others to load...');
            OpenSyncOverlay.updateStatus('Loading...');
        }

        if (participantCount > 1) {
            scheduleVideoReadySignal(2000);
        } else {
            isNavigatingAway = false;
        }
    }

    async function handleRoomJoined(payload) {
        roomCode = payload.roomCode;
        serverPendingSync = payload.pendingSync === true;
        lastWaitingStatus = '';
        participantId = payload.participantId || participantId;
        isHost = payload.isHost === true;
        participantCount = payload.participants || 2;
        roomPlatform = payload.platform || roomPlatform || currentPlatform;
        roomVideoUrl = payload.currentUrl || roomVideoUrl || window.location.href;

        // If a user followed the room's own "Open video" link, this is not a
        // local navigation even though the page URL changed.
        if (isNavigation && payload.currentUrl &&
            isSameContent(payload.currentUrl, window.location.href, currentPlatform)) {
            isNavigation = false;
        }

        // Respond to the popup before any redirect can tear down the message
        // channel. This used to make successful joins look like failures.
        resolvePendingJoin({
            success: true,
            roomCode,
            participants: participantCount,
            platform: roomPlatform,
            isHost
        });

        // Set platform from room if available. Never replace a platform that was
        // detected on the current page with a stale source platform.
        if (payload.platform === 'global') {
            currentPlatform = 'global';
            isGlobalMode = true;
            console.log('[OpenSync] Global Mode enabled from room platform');
            OpenSyncVideoController.setPlatform(currentPlatform);
        } else if (payload.platform && (!currentPlatform || currentPlatform === payload.platform)) {
            currentPlatform = payload.platform;
            console.log('[OpenSync] Platform set from room:', currentPlatform);
            OpenSyncVideoController.setPlatform(currentPlatform);
        }

        console.log('[OpenSync] Joined room:', roomCode, 'host:', isHost, 'platform:', roomPlatform);

        await persistRoomSession();

        // Update content tracking to match the current page.
        lastKnownUrl = window.location.href;
        lastKnownContentId = getContentIdFromUrl(window.location.href, currentPlatform);

        // A manual navigation updates the room; a join follows the room.
        let redirected = false;

        if (isNavigation) {
            console.log('[OpenSync] Manual navigation detected');
            isNavigation = false;
            isReconnectingAfterRedirect = false;

            if (isHost) {
                await broadcastLocalUrlChange(0);
            } else if (isMainFrame) {
                OpenSyncOverlay.addSystemMessage('Only the host can change the video.');
                if (payload.currentUrl) showOpenRoomLink(payload.currentUrl);
            }
        } else if (payload.currentUrl && !isReconnectingAfterRedirect &&
                   !isSameContent(payload.currentUrl, window.location.href, currentPlatform)) {

            if (!canAutoRedirectTo(payload.currentUrl)) {
                console.warn('[OpenSync] Refusing unsafe automatic redirect:', payload.currentUrl);
                showOpenRoomLink(payload.currentUrl);
            } else {
                // Per-origin redirect guard.
                let redirectCount = 0;
                try {
                    redirectCount = parseInt(sessionStorage.getItem('opensync_redirect_count') || '0', 10);
                } catch (error) {}

                if (redirectCount >= 1) {
                    console.warn('[OpenSync] Already redirected this session, refusing another redirect');
                    await clearRedirectArtifacts();
                    if (isMainFrame) {
                        OpenSyncOverlay.addSystemMessage('The room is on another video.');
                        showOpenRoomLink(payload.currentUrl);
                    }
                } else {
                    console.log('[OpenSync] Joining from different page, redirecting to video:', payload.currentUrl);
                    try {
                        sessionStorage.setItem('opensync_redirect_count', String(redirectCount + 1));
                    } catch (error) {}

                    isPendingRedirect = true;
                    isNavigatingAway = true;
                    pendingRedirectUrl = payload.currentUrl;

                    // Persist before navigating. The target tab is the same
                    // browsing context and will reclaim the session.
                    await persistRoomSession(payload.currentUrl);

                    try {
                        await browser.storage.local.set({
                            [redirectStorageKey('redirect')]: Date.now(),
                            [redirectStorageKey('just_switched_url')]: true,
                            [redirectStorageKey('sync_time')]: payload.syncTime || 0
                        });
                    } catch (error) {
                        console.warn('[OpenSync] Failed to save redirect flags:', error);
                    }

                    lastKnownUrl = payload.currentUrl;
                    lastKnownContentId = getContentIdFromUrl(payload.currentUrl, currentPlatform);

                    // Give the popup response a moment to leave before the page
                    // unloads, then suspend (not explicitly leave) the room.
                    await new Promise(resolve => setTimeout(resolve, 50));
                    OpenSyncWebSocketClient.suspendForNavigation();
                    window.location.href = payload.currentUrl;
                    redirected = true;
                    return;
                }
            }
        }

        isReconnectingAfterRedirect = false;

        // Only create overlay in main frame
        if (isMainFrame) {
            OpenSyncOverlay.create({
                onChatSend: (text) => {
                    OpenSyncWebSocketClient.sendChat(text);
                    OpenSyncOverlay.addChatMessage(username, text, true);
                },
                onForceSync: handleForceSync
            });
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
            OpenSyncOverlay.updateStatus('Syncing');

            // Only show "Joined" message if not a reconnection after redirect
            if (!payload.isReconnection) {
                OpenSyncOverlay.addSystemMessage('Joined the room!');
            } else {
                console.log('[OpenSync] Reconnected after navigation - staying synced');
            }
        }

        // If the room is in a URL transition, tell the server this client is
        // ready once its player has loaded.
        if (payload.pendingSync && !redirected) {
            // Do not re-enter the loading state if ALL_READY already arrived
            // while this join handler was running.
            if (!lastAllReadyAt || Date.now() - lastAllReadyAt > 5000) {
                isWaitingForAllReady = true;
                scheduleVideoReadySignal(1500);
            }
        }

        OpenSyncWebSocketClient.requestSync();
    }

    function handleHostChanged(payload) {
        // The same broadcast goes to every client; only the named participant
        // is the new host. participantId is a public per-membership identifier;
        // the secret reconnection clientId is never broadcast.
        isHost = payload.participantId
            ? payload.participantId === participantId
            : payload.username === username;

        participantCount = payload.participants || participantCount;
        if (!isHost) return;
        console.log('[OpenSync] You are now the host');

        if (isMainFrame) {
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
            OpenSyncOverlay.addSystemMessage('You are now the room host');
        }

        try {
            browser.runtime.sendMessage({
                type: 'SET_ROOM',
                room: {
                    code: roomCode,
                    participants: participantCount,
                    isHost,
                    platform: roomPlatform || currentPlatform,
                    tabId
                }
            }).catch(() => {});
        } catch (error) {}
    }

    function handleRoomError(payload) {
        console.error('[OpenSync] Room error:', payload.message);

        resolvePendingJoin({
            success: false,
            error: payload.message || 'Room error'
        });
        resolvePendingCreate({
            success: false,
            error: payload.message || 'Room error'
        });

        // Clear the client-side room marker so a later disconnect does not
        // attempt to reconnect to a room the server just rejected.
        OpenSyncWebSocketClient.leaveRoom();
        serverPendingSync = false;
        lastWaitingStatus = '';
        isWaitingForAllReady = false;
        isNavigatingAway = false;
        isPendingRedirect = false;
        cancelRoomTimeouts();

        browser.storage.local.remove(['opensync_room', ...redirectArtifactKeys()]).catch(() => {});
        try {
            browser.runtime.sendMessage({ type: 'ROOM_DISCONNECTED' }).catch(() => {});
        } catch (error) {}

        if (isMainFrame && OpenSyncOverlay.exists()) {
            OpenSyncOverlay.addSystemMessage('Error: ' + payload.message);
        }
    }

    function onRoomVideoPage() {
        if (!roomVideoUrl) return true;
        return isSameContent(roomVideoUrl, window.location.href, currentPlatform);
    }

    // Remote video control handlers
    function handleRemoteVideoControl(type, payload) {
        // Ignore remote commands if a redirect is pending - we're about to change pages
        if (isPendingRedirect) {
            console.log(`[OpenSync] Ignoring remote ${type} (redirect pending to ${pendingRedirectUrl})`);
            return;
        }

        if (!onRoomVideoPage()) {
            console.log(`[OpenSync] Ignoring remote ${type} (not on room video)`);
            return;
        }
        
        // Ignore remote commands if waiting for all users to be ready
        if (isWaitingForAllReady) {
            console.log(`[OpenSync] Ignoring remote ${type} (waiting for all users to load)`);
            return;
        }
        
        // Ignore remote commands if user is actively interacting
        if (Date.now() - lastLocalActionTime < IGNORE_INCOMING_MS) {
            console.log(`[OpenSync] Ignoring remote ${type} (recent local action)`);
            return;
        }

        console.log('[OpenSync] Remote command received:', type, 'at', payload.currentTime?.toFixed(2));

        // Global Mode: Relay commands to iframe if we have an iframe video source
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            console.log('[OpenSync] Relaying command to iframe (Global Mode)');
            
            switch (type) {
                case 'PLAY':
                    lastPlayingState = true;
                    sendCommandToIframe('PLAY', { currentTime: payload.currentTime });
                    break;
                case 'PAUSE':
                    lastPlayingState = false;
                    sendCommandToIframe('PAUSE', { currentTime: payload.currentTime });
                    break;
                case 'SEEK':
                    sendCommandToIframe('SEEK', { 
                        currentTime: payload.currentTime, 
                        isPlaying: payload.isPlaying 
                    });
                    if (payload.isPlaying === true) {
                        lastPlayingState = true;
                    } else if (payload.isPlaying === false) {
                        lastPlayingState = false;
                    }
                    break;
                case 'BUFFER':
                    if (payload.isBuffering) {
                        lastPlayingState = false;
                        sendCommandToIframe('PAUSE', { currentTime: payload.currentTime });
                        if (isMainFrame) {
                            OpenSyncOverlay.addSystemMessage(payload.username + ' is buffering...');
                        }
                    }
                    break;
            }
            return;
        }

        // Standard mode: Control local video directly
        switch (type) {
            case 'PLAY':
                // Update local state tracker so we don't echo back
                lastPlayingState = true;
                // Only seek if we are significantly off (> 0.5s)
                const localState = OpenSyncVideoController.getState();
                if (localState) {
                    const currentDiffPlay = Math.abs(localState.currentTime - payload.currentTime);
                    if (currentDiffPlay > 0.5) {
                        OpenSyncVideoController.seek(payload.currentTime);
                    }
                }
                OpenSyncVideoController.play();
                if (!isGlobalMode) {
                    verifyPlaybackStarted();
                }
                break;
            case 'PAUSE':
                // Update local state tracker so we don't echo back
                lastPlayingState = false;
                // Only seek if we are significantly off (> 0.5s)
                const localStatePause = OpenSyncVideoController.getState();
                if (localStatePause) {
                    const currentDiffPause = Math.abs(localStatePause.currentTime - payload.currentTime);
                    if (currentDiffPause > 0.5) {
                        OpenSyncVideoController.seek(payload.currentTime);
                    }
                }
                OpenSyncVideoController.pause();
                break;
            case 'SEEK':
                OpenSyncVideoController.seek(payload.currentTime);
                // Preserve play/pause state after seeking
                if (payload.isPlaying === true) {
                    lastPlayingState = true;
                    // Add small delay to let seek settle before playing
                    scheduleRoomTimeout(() => {
                        OpenSyncVideoController.play();
                        verifyPlaybackStarted();
                    }, 500);
                } else if (payload.isPlaying === false) {
                    lastPlayingState = false;
                    OpenSyncVideoController.pause();
                }
                break;
            case 'BUFFER':
                if (payload.isBuffering) {
                    console.log('[OpenSync] Remote user buffering, pausing...');
                    lastPlayingState = false; // Remotely paused
                    OpenSyncVideoController.pause();
                    if (isMainFrame) {
                        OpenSyncOverlay.addSystemMessage(payload.username + ' is buffering...');
                    }
                }
                break;
        }
    }

    function handleRemoteSync(payload) {
        // Ignore sync updates if a redirect is pending
        if (isPendingRedirect) {
            console.log('[OpenSync] Ignoring sync (redirect pending)');
            return;
        }

        if (!onRoomVideoPage()) {
            console.log('[OpenSync] Ignoring sync (not on room video)');
            return;
        }
        
        // Ignore sync updates if waiting for all users to be ready
        if (isWaitingForAllReady) {
            console.log('[OpenSync] Ignoring sync (waiting for all users to load)');
            return;
        }
        
        // Ignore sync updates if user is actively interacting
        if (Date.now() - lastLocalActionTime < IGNORE_INCOMING_MS) {
            return;
        }

        console.log('[OpenSync] Sync received:', payload);

        // Update local state tracker to match remote state
        // This is CRITICAL: otherwise we might ignore valid user actions because we think we are in the wrong state.
        if (typeof payload.isPlaying === 'boolean') {
            lastPlayingState = payload.isPlaying;
        }

        // Global Mode: Relay sync to iframe
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            console.log('[OpenSync] Relaying sync to iframe (Global Mode)');
            sendCommandToIframe('SYNC', {
                state: {
                    currentTime: payload.currentTime,
                    isPlaying: payload.isPlaying,
                    playbackRate: payload.playbackRate
                }
            });
            return;
        }

        OpenSyncVideoController.syncToState({
            currentTime: payload.currentTime,
            isPlaying: payload.isPlaying,
            playbackRate: payload.playbackRate
        });
    }

    function handleSyncRequest(payload) {
        // Only the host on the room's current video can answer.
        if (!isHost || !onRoomVideoPage()) return;

        // Global Mode: Request state from iframe
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            console.log('[OpenSync] Requesting state from iframe for sync request');
            requestIframeState();
            return; // Response will be sent when STATE_RESPONSE is received
        }

        const state = OpenSyncVideoController.getState();
        if (state) {
            console.log('[OpenSync] Responding to sync request with state:', state);
            OpenSyncWebSocketClient.sendSync({
                currentTime: state.currentTime,
                isPlaying: state.isPlaying,
                playbackRate: state.playbackRate
            });
        }
    }

    function handleChatMessage(payload) {
        if (!isMainFrame) return;

        // The server excludes the sender, but use the public participant id
        // rather than the display name so two users with the same name can chat.
        if (payload.participantId && payload.participantId === participantId) return;
        if (!payload.participantId && payload.username === username) return;

        OpenSyncOverlay.addChatMessage(payload.username, payload.text, false);
    }

    function handleUserJoined(payload) {
        participantCount = payload.participants || participantCount + 1;
        if (isMainFrame) {
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
            OpenSyncOverlay.addSystemMessage(payload.username + ' joined the room');
        }

        // Notify popup
        try {
            browser.runtime.sendMessage({
                type: 'PARTICIPANT_UPDATE',
                count: participantCount
            }).catch(() => { });
        } catch (e) { }
    }

    function handleUserLeft(payload) {
        participantCount = payload.participants || Math.max(1, participantCount - 1);
        if (isMainFrame) {
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
            OpenSyncOverlay.addSystemMessage(payload.username + ' left the room');
        }

        // Notify popup
        try {
            browser.runtime.sendMessage({
                type: 'PARTICIPANT_UPDATE',
                count: participantCount
            }).catch(() => { });
        } catch (e) { }
    }

    function handleRoomState(payload) {
        participantCount = payload.participants || 1;
        if (isMainFrame) {
            OpenSyncOverlay.updateRoomInfo(roomCode, participantCount);
        }

        // Sync to current video state if provided
        if (payload.videoState) {
            handleRemoteSync(payload.videoState);
        }
    }

    // Message handlers from popup/background (only in main frame)
    if (isMainFrame && typeof browser !== 'undefined') {
        browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
            console.log('[OpenSync] Message received:', message.type);

            switch (message.type) {
                case 'CREATE_ROOM':
                    handleCreateRoom(message, sendResponse);
                    return true;

                case 'JOIN_ROOM':
                    handleJoinRoom(message, sendResponse);
                    return true;

                case 'LEAVE_ROOM':
                    handleLeaveRoom(sendResponse);
                    return true;

                case 'GET_SESSION_STATUS':
                    sendResponse({
                        connected: isConnected && !!roomCode,
                        roomCode,
                        participants: participantCount,
                        isHost,
                        platform: roomPlatform || currentPlatform,
                        tabId
                    });
                    return false;

                case 'ROOM_UPDATED':
                    // Background script informing us about room state
                    if (message.room) {
                        roomCode = message.room.code;
                        isHost = message.room.isHost;
                        participantCount = message.room.participants || 1;
                    }
                    return false;

                case 'ROOM_LEFT':
                    handleLeaveRoom(() => { });
                    return false;

                default:
                    return false;
            }
        });
    }

    async function handleCreateRoom(message, sendResponse) {
        try {
            await identityReady;
            cancelRoomTimeouts();
            OpenSyncWebSocketClient.setClientId(clientId);

            isGlobalMode = !!message.globalMode;

            // Check if Global Mode is requested
            if (message.globalMode) {
                isGlobalMode = true;
                currentPlatform = 'global';
                console.log('[OpenSync] Creating room in Global Mode');
                // Initialize global bridge for event capture
                OpenSyncVideoController.setPlatform(currentPlatform);
            } else if (message.platform) {
                // Set platform if provided
                currentPlatform = message.platform;
                OpenSyncVideoController.setPlatform(currentPlatform);
                console.log('[OpenSync] Creating room with platform:', currentPlatform);
            } else {
                console.log('[OpenSync] Creating room without platform selection');
            }

            roomPlatform = currentPlatform;

            // Set username if provided
            if (message.username) {
                username = message.username;
                console.log('[OpenSync] Setting username:', username);
            }

            // Initialize if needed
            if (!isInitialized) {
                await init();
            }

            // Re-detect video with platform (including Global Mode for bridge initialization)
            if (currentPlatform) {
                OpenSyncVideoController.redetect(currentPlatform);
            }

            // Check if we have a local video
            hasLocalVideo = OpenSyncVideoController.isAvailable();
            console.log('[OpenSync] Has local video:', hasLocalVideo, 'Has iframe video:', !!iframeVideoSource);

            // If no local video and no iframe video yet, that's okay for Global Mode
            // The iframe will announce itself when the video loads
            if (!hasLocalVideo && !iframeVideoSource && !isGlobalMode) {
                console.warn('[OpenSync] No video detected, but continuing...');
            }

            // Connect to server
            serverUrl = message.serverUrl || serverUrl;
            const connected = await connectToServer(serverUrl);

            if (!connected) {
                sendResponse({ success: false, error: 'Could not connect to server' });
                return;
            }

            // The response is delivered by handleRoomCreated or handleRoomError
            // so server-side errors surface immediately instead of waiting for
            // a timeout.
            if (pendingCreateRequest) {
                resolvePendingCreate({ success: false, error: 'Room creation superseded' });
            }

            const request = { sendResponse, timer: null };
            request.timer = setTimeout(() => {
                resolvePendingCreate({ success: false, error: 'Room creation timeout' });
            }, 5000);
            pendingCreateRequest = request;

            // Create room with platform (use 'global' for Global Mode)
            const sent = OpenSyncWebSocketClient.createRoom(username, currentPlatform);
            if (!sent) {
                resolvePendingCreate({ success: false, error: 'Could not send room creation request' });
            }
        } catch (error) {
            console.error('[OpenSync] Create room error:', error);
            const messageText = error.message || 'Create room error';
            if (pendingCreateRequest) {
                resolvePendingCreate({ success: false, error: messageText });
            } else {
                sendResponse({ success: false, error: messageText });
            }
        }
    }

    function handleJoinRoom(message, sendResponse) {
        (async () => {
            try {
                await identityReady;
                cancelRoomTimeouts();
                OpenSyncWebSocketClient.setClientId(clientId);

                console.log('[OpenSync] Joining room:', message.roomCode);

                if (message.username) {
                    username = message.username;
                    console.log('[OpenSync] Setting username:', username);
                }

                if (!isInitialized) {
                    await init();
                }

                serverUrl = message.serverUrl || serverUrl;
                const connected = await connectToServer(serverUrl);

                if (!connected) {
                    sendResponse({ success: false, error: 'Could not connect to server' });
                    return;
                }

                // The join response is delivered by handleRoomJoined or
                // handleRoomError. Responding before a redirect prevents the
                // popup from seeing a false "Could not connect" error.
                if (pendingJoinRequest) {
                    resolvePendingJoin({ success: false, error: 'Join superseded' });
                }

                const request = { sendResponse, timer: null };
                request.timer = setTimeout(() => {
                    resolvePendingJoin({ success: false, error: 'Join timeout' });
                }, 6000);
                pendingJoinRequest = request;

                OpenSyncWebSocketClient.joinRoom(message.roomCode, username);
            } catch (error) {
                console.error('[OpenSync] Join room error:', error);
                resolvePendingJoin({ success: false, error: error.message });
            }
        })();
    }

    function handleLeaveRoom(sendResponse) {
        OpenSyncWebSocketClient.disconnect();
        cancelRoomTimeouts();
        if (isMainFrame) {
            OpenSyncOverlay.destroy();
        }

        isConnected = false;
        isHost = false;
        roomCode = null;
        roomPlatform = null;
        roomVideoUrl = null;
        participantId = null;
        lastAllReadyAt = 0;
        participantCount = 1;
        isReconnectingAfterRedirect = false;
        isPendingRedirect = false;
        pendingRedirectUrl = null;
        isNavigatingAway = false;
        isWaitingForAllReady = false;
        isGlobalMode = false;
        serverPendingSync = false;
        lastWaitingStatus = '';
        lastPlayingState = null;
        lastLocalActionTime = 0;
        isLocallyBuffering = false;
        sentBufferPause = false;
        pendingSyncTime = 0;
        iframeVideoSource = null;
        iframeVideoFrameId = null;
        iframeVideoScore = -1;

        browser.storage.local.remove([
            'opensync_room',
            ...redirectArtifactKeys()
        ]).catch(() => {});
        try { sessionStorage.removeItem('opensync_redirect_count'); } catch (e) {}

        resolvePendingJoin({ success: false, error: 'Left room' });
        resolvePendingCreate({ success: false, error: 'Left room' });
        sendResponse({ success: true });
    }

    // Handle remote Force Sync command
    function handleRemoteForceSync(payload) {
        if (!onRoomVideoPage()) return;
        if (!payload || typeof payload.currentTime !== 'number' || !Number.isFinite(payload.currentTime)) {
            return;
        }

        console.log('[OpenSync] Received Force Sync command at', payload.currentTime.toFixed(2));

        // Show message to user
        if (isMainFrame) {
            OpenSyncOverlay.addSystemMessage('Syncing to ' + payload.currentTime?.toFixed(1) + 's...');
        }

        // Global Mode: Relay force sync to iframe
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            console.log('[OpenSync] Relaying Force Sync to iframe (Global Mode)');
            
            // Step 1: Pause
            sendCommandToIframe('PAUSE', { currentTime: payload.currentTime });
            
            // Step 2: Seek (with delay)
            scheduleRoomTimeout(() => {
                sendCommandToIframe('SEEK', { currentTime: payload.currentTime, isPlaying: true });
                
                // Step 3: Play after seek settles
                scheduleRoomTimeout(() => {
                    sendCommandToIframe('PLAY', { currentTime: payload.currentTime });
                    lastPlayingState = true;
                    lastLocalActionTime = 0;
                    
                    if (isMainFrame) {
                        OpenSyncOverlay.addSystemMessage('Synced!');
                    }
                }, 500);
            }, 200);
            return;
        }

        // Execute force sync sequence: pause → seek → play
        const videoController = OpenSyncVideoController;

        // Step 1: Pause
        videoController.pause();

        // Step 2: Seek to target time (with small delay to ensure pause is processed)
        scheduleRoomTimeout(() => {
            videoController.seek(payload.currentTime);

            // Step 3: Play after seek settles
            scheduleRoomTimeout(() => {
                videoController.play();
                verifyPlaybackStarted();

                // Update our state tracking
                lastPlayingState = true;
                lastLocalActionTime = 0; // Allow remote commands

                if (isMainFrame) {
                    OpenSyncOverlay.addSystemMessage('Synced!');
                }
            }, 500);
        }, 200);
    }

    // Handle ALL_READY - all users have loaded, time to sync and play
    function handleAllReady(payload) {
        if (!onRoomVideoPage()) return;
        console.log('[OpenSync] All users ready! Syncing to', payload.currentTime, 'seconds');

        lastAllReadyAt = Date.now();
        isWaitingForAllReady = false;
        serverPendingSync = false;
        lastWaitingStatus = '';
        
        if (isMainFrame) {
            OpenSyncOverlay.addSystemMessage('All users ready - playing!');
            OpenSyncOverlay.updateStatus('Syncing');
        }
        
        const syncTime = Number.isFinite(payload.currentTime) ? payload.currentTime : 0;
        
        // Global Mode: Relay to iframe
        if (isGlobalMode && iframeVideoSource && !OpenSyncVideoController.isAvailable()) {
            sendCommandToIframe('SEEK', { currentTime: syncTime, isPlaying: true });
            scheduleRoomTimeout(() => {
                sendCommandToIframe('PLAY', { currentTime: syncTime });
                lastPlayingState = true;
                lastLocalActionTime = 0;
            }, 300);
            return;
        }
        
        // Sync and play
        const videoController = OpenSyncVideoController;
        
        // Seek to sync time
        videoController.seek(syncTime);
        
        // Play after seek settles
        scheduleRoomTimeout(() => {
            videoController.play();
            lastPlayingState = true;
            lastLocalActionTime = 0; // Allow remote commands
            verifyPlaybackStarted();
        }, 300);
    }

    function handlePlaybackBlocked(reason) {
        if (!isMainFrame) return;

        const now = Date.now();
        if (now - lastPlaybackBlockedAt < 3000) return;
        lastPlaybackBlockedAt = now;

        console.log('[OpenSync] Playback was blocked:', reason);

        if (typeof OpenSyncOverlay.showPlayPrompt === 'function') {
            OpenSyncOverlay.showPlayPrompt(() => {
                OpenSyncOverlay.hidePlayPrompt();
                OpenSyncVideoController.resumePlayback();
            });
        } else {
            OpenSyncOverlay.addSystemMessage('Click play to start synced playback');
        }
    }

    function verifyPlaybackStarted(delay = 1200) {
        if (!isMainFrame) return;

        scheduleRoomTimeout(() => {
            if (!isConnected || !roomCode || isPendingRedirect || isNavigatingAway || !onRoomVideoPage()) {
                return;
            }
            const state = OpenSyncVideoController.getState();
            if (state && state.isPlaying === false) {
                handlePlaybackBlocked('AutoplayBlocked');
            }
        }, delay);
    }

    function sendHeartbeatSync() {
        if (!isMainFrame || !isConnected || !roomCode || !isHost) return;
        if (isPendingRedirect || isWaitingForAllReady || isNavigatingAway) return;

        const state = OpenSyncVideoController.getState();
        if (!state) return;

        OpenSyncWebSocketClient.sendSync({
            currentTime: state.currentTime,
            isPlaying: state.isPlaying,
            playbackRate: state.playbackRate || 1
        });
    }

    // Handle WAITING_FOR_OTHERS - show loading status
    function handleWaitingForOthers(payload) {
        console.log(`[OpenSync] Waiting for others: ${payload.ready}/${payload.total} ready`);
        serverPendingSync = true;

        if (isMainFrame) {
            OpenSyncOverlay.updateStatus(`Loading (${payload.ready}/${payload.total})`);
            const waitingStatus = `${payload.ready}/${payload.total}`;
            if (payload.ready < payload.total && waitingStatus !== lastWaitingStatus) {
                lastWaitingStatus = waitingStatus;
                OpenSyncOverlay.addSystemMessage(`Waiting for others to load... (${payload.ready}/${payload.total})`);
            }
        }
    }

    // Send VIDEO_READY signal when our video is ready to play
    function sendVideoReadySignal() {
        if (!isConnected) return;

        console.log('[OpenSync] Sending VIDEO_READY signal');
        isNavigatingAway = false;
        OpenSyncWebSocketClient.sendVideoReady();
        
        if (isMainFrame) {
            OpenSyncOverlay.addSystemMessage('Video loaded, waiting for others...');
        }
    }

    // URL Sync Logic - track redirect state locally to avoid async check every second
    let isInRedirectMode = false;
    let checkUrlInitialized = false;

    if (isMainFrame) {
        identityReady.then(() => browser.storage.local.get(redirectStorageKey('redirect')))
            .then(result => {
                const ts = result[redirectStorageKey('redirect')];
                const isFresh = typeof ts === 'number' ? (Date.now() - ts < 30000) : ts === true;
                isInRedirectMode = !!ts && isFresh;
                if (isInRedirectMode) {
                    console.log('[OpenSync] Redirect mode detected, suppressing URL checks for 5s');
                    setTimeout(() => {
                        isInRedirectMode = false;
                    }, 5000);
                }
                checkUrlInitialized = true;
            })
            .catch(() => {
                checkUrlInitialized = true;
            });
    } else {
        checkUrlInitialized = true;
    }
    
    // Safety timeout: clear isWaitingForAllReady if it stays true too long
    // This prevents the client from being stuck if ALL_READY is never received
    let waitingForReadyStartTime = null;
    const MAX_WAITING_TIME = 20000; // Server forces the transition at 15s
    
    setInterval(() => {
        if (isWaitingForAllReady) {
            if (!waitingForReadyStartTime) {
                waitingForReadyStartTime = Date.now();
            } else if (Date.now() - waitingForReadyStartTime > MAX_WAITING_TIME) {
                console.log('[OpenSync] Safety timeout: clearing isWaitingForAllReady after', MAX_WAITING_TIME/1000, 'seconds');
                isWaitingForAllReady = false;
                isNavigatingAway = false;
                waitingForReadyStartTime = null;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Syncing');
                    OpenSyncOverlay.addSystemMessage('Sync ready (timeout fallback)');
                }
            }
        } else {
            waitingForReadyStartTime = null;
        }
    }, 5000);
    
    function checkUrl() {
        if (!checkUrlInitialized) {
            return;
        }
        
        if (isInRedirectMode || isPendingRedirect) {
            return;
        }
        
        if (isWaitingForAllReady) {
            return;
        }

        const currentUrl = window.location.href;
        
        if (currentUrl === lastKnownUrl) {
            return;
        }

        // SPA navigation can change platform without a full page load.
        if (!isGlobalMode && window.OpenSyncPlatformControllers) {
            const newPlatform = window.OpenSyncPlatformControllers.detectPlatform();
            if (newPlatform && newPlatform !== currentPlatform) {
                currentPlatform = newPlatform;
                OpenSyncVideoController.setPlatform(newPlatform);
            }
        }

        const currentContentId = getContentIdFromUrl(currentUrl, currentPlatform);
        const previousContentId = lastKnownContentId;

        lastKnownUrl = currentUrl;
        lastKnownContentId = currentContentId;

        if (currentContentId && previousContentId && currentContentId === previousContentId) {
            console.log('[OpenSync] URL params changed but same content, not broadcasting');
            return;
        }

        if (!isConnected || !currentContentId) {
            return;
        }

        if (!isHost) {
            if (roomVideoUrl && isSameContent(currentUrl, roomVideoUrl, currentPlatform)) {
                console.log('[OpenSync] Returned to room video, requesting sync');
                isNavigatingAway = false;
                isWaitingForAllReady = false;
                if (isMainFrame) {
                    OpenSyncOverlay.updateStatus('Syncing');
                }
                OpenSyncWebSocketClient.requestSync();
                return;
            }

            console.log('[OpenSync] Local navigation ignored: only the host can change the video');
            if (isMainFrame) {
                OpenSyncOverlay.addSystemMessage('Only the host can change the video.');
                if (roomVideoUrl) showOpenRoomLink(roomVideoUrl);
            }
            return;
        }

        console.log('[OpenSync] Content changed to:', currentContentId);

        // The old video's timestamp is meaningless for new content. Start the
        // new content from the beginning instead of seeking everyone near the
        // previous episode's end.
        broadcastLocalUrlChange(0);
    }

    function handleUrlChangeAccepted(payload) {
        if (!payload) return;
        serverPendingSync = payload.waitingForOthers === true;
        if (payload.waitingForOthers) return;

        // The server has no other active participants for this transition
        // (for example the other viewer just disconnected). Do not sit in the
        // 20-second loading state.
        if (isWaitingForAllReady) {
            isWaitingForAllReady = false;
            isNavigatingAway = false;
            if (isMainFrame) {
                OpenSyncOverlay.updateStatus('Syncing');
            }
        }
    }

    function handleActionDenied(payload) {
        if (!payload) return;

        isWaitingForAllReady = false;
        isNavigatingAway = false;
        isPendingRedirect = false;
        serverPendingSync = false;
        lastWaitingStatus = '';
        cancelRoomTimeouts();

        if (payload.action === 'URL_CHANGE' && payload.currentUrl) {
            roomVideoUrl = payload.currentUrl;
        }

        if (isMainFrame) {
            OpenSyncOverlay.updateStatus('Syncing');
            OpenSyncOverlay.addSystemMessage(payload.message || 'Action not allowed');
            if (payload.currentUrl) showOpenRoomLink(payload.currentUrl);
        }
    }

    async function handleRemoteUrlChange(payload) {
        console.log('[OpenSync] Remote URL change received:', payload.url);

        if (!payload || typeof payload.url !== 'string') return;

        let newUrl;
        try {
            newUrl = new URL(payload.url);
        } catch (error) {
            console.error('[OpenSync] Invalid URL update:', error);
            return;
        }

        if (newUrl.protocol !== 'http:' && newUrl.protocol !== 'https:') {
            console.warn('[OpenSync] Refusing to open unsafe protocol:', newUrl.protocol);
            return;
        }

        roomVideoUrl = newUrl.href;
        serverPendingSync = true;
        lastWaitingStatus = '';

        // The server updates the room platform when the sender navigates to a
        // different supported site. Use it for the redirect allowlist so
        // cross-platform episode changes still work.
        if (payload.platform && roomPlatform !== payload.platform) {
            roomPlatform = payload.platform;
        }

        // Check if we're already on the same content
        if (isSameContent(newUrl.href, window.location.href, currentPlatform)) {
            console.log('[OpenSync] Already on same content, acknowledging URL change');
            // The server marked this client as not ready. It is already on the
            // target page, so acknowledge readiness instead of stalling the
            // room until the timeout.
            scheduleVideoReadySignal(500);
            return;
        }
        
        // Check if this is the same URL we're already redirecting to (prevent loop)
        if (isPendingRedirect && pendingRedirectUrl === newUrl.href) {
            console.log('[OpenSync] Already redirecting to this URL, ignoring duplicate');
            return;
        }

        // Never force a cross-origin navigation unless the room's platform
        // explicitly owns that hostname. This prevents a participant from
        // sending every viewer to a phishing lookalike domain.
        if (!canAutoRedirectTo(newUrl.href)) {
            console.warn('[OpenSync] Refusing unsafe automatic redirect:', newUrl.href);
            showOpenRoomLink(newUrl.href);
            return;
        }

        const syncTime = typeof payload.syncTime === 'number' && Number.isFinite(payload.syncTime)
            ? payload.syncTime
            : 0;

        cancelRoomTimeouts();
        isPendingRedirect = true;
        isNavigatingAway = true;
        isWaitingForAllReady = true;
        lastAllReadyAt = 0;
        pendingRedirectUrl = newUrl.href;
        pendingSyncTime = syncTime;

        console.log(`[OpenSync] Auto-redirecting to: ${newUrl.href} (sync time: ${syncTime}s)`);

        try {
            OpenSyncVideoController.pause();
        } catch (error) {}

        if (isMainFrame) {
            OpenSyncOverlay.addSystemMessage('Loading new video...');
            OpenSyncOverlay.updateStatus('Loading...');
        }

        lastKnownUrl = newUrl.href;
        lastKnownContentId = getContentIdFromUrl(newUrl.href, currentPlatform);

        try {
            const redirectCount = parseInt(sessionStorage.getItem('opensync_redirect_count') || '0', 10);
            sessionStorage.setItem('opensync_redirect_count', String(redirectCount + 1));
        } catch (error) {}

        try {
            await persistRoomSession(newUrl.href);
            await browser.storage.local.set({
                [redirectStorageKey('redirect')]: Date.now(),
                [redirectStorageKey('just_switched_url')]: true,
                [redirectStorageKey('sync_time')]: syncTime
            });
        } catch (error) {
            console.error('[OpenSync] Failed to save redirect flags:', error);
        }

        // Close without LEAVE_ROOM so the server can restore this client (and
        // host status) during the reconnect grace period.
        OpenSyncWebSocketClient.suspendForNavigation();
        window.location.href = newUrl.href;
    }

    // Get display name for platform from hostname
    function getPlatformDisplayName(hostname) {
        const h = hostname.toLowerCase();
        if (h.endsWith('youtube.com') || h.endsWith('youtu.be') || h.endsWith('youtube-nocookie.com')) return 'YouTube';
        if (h === 'netflix.com' || h.endsWith('.netflix.com')) return 'Netflix';
        if (h === 'primevideo.com' || h.endsWith('.primevideo.com') || h === 'amazon.com' || h.endsWith('.amazon.com')) return 'Prime Video';
        if (h === 'hotstar.com' || h.endsWith('.hotstar.com')) return 'Hotstar';
        return hostname;
    }

    // Start initialization
    // Ensure platform is known
    if (window.OpenSyncPlatformControllers && !currentPlatform) {
        // Auto-detect the platform on load (Global Mode is selected later).
        currentPlatform = window.OpenSyncPlatformControllers.detectPlatform();
        if (currentPlatform) {
            console.log('[OpenSync] Auto-detected platform on load:', currentPlatform);
        }
    }

    init();

    // Re-detect video on navigation (for SPAs)
    if (isMainFrame) {
        let lastUrl = location.href;
        new MutationObserver(() => {
            const currentUrl = location.href;
            if (currentUrl !== lastUrl) {
                lastUrl = currentUrl;
                console.log('[OpenSync] URL changed, re-detecting video');
                // Re-detect platform too, unless Global Mode was explicitly chosen.
                if (!isGlobalMode && window.OpenSyncPlatformControllers) {
                    const newPlatform = window.OpenSyncPlatformControllers.detectPlatform();
                    if (newPlatform && newPlatform !== currentPlatform) {
                        currentPlatform = newPlatform;
                        OpenSyncVideoController.setPlatform(currentPlatform);
                    }
                }

                setTimeout(() => {
                    OpenSyncVideoController.redetect(currentPlatform);
                }, 1000);
            }
        }).observe(document, { subtree: true, childList: true });
    }

    console.log(`[OpenSync] Content script ready in ${frameInfo}`);

})();
