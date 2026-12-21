// OpenSync Platform Controllers
// Platform-specific video detection and control logic for Netflix, Prime Video, and Hotstar

const OpenSyncPlatformControllers = (function () {
    'use strict';

    // Platform configurations with selectors and quirks
    const platforms = {
        netflix: {
            name: 'Netflix',
            hostnames: ['netflix.com', 'www.netflix.com'],
            videoSelectors: [
                '.watch-video--player-view video',
                'video.VideoPlayer',
                '.NFPlayer video',
                'video[src*="nflxvideo"]',
                'video'
            ],
            // Netflix uses shadow DOM in some cases
            useShadowDOM: true,
            // Netflix quirks: may need to wait for video to be "active"
            quirks: {
                waitForReady: true,
                minDuration: 30 // Only consider videos longer than 30s
            },
            // Netflix Bridge Control
            controls: {
                play: () => sendBridgeCommand('PLAY'),
                pause: () => sendBridgeCommand('PAUSE'),
                seek: (time) => sendBridgeCommand('SEEK', { time })
            },
            init: () => {
                injectInlineScript(`
                    // OpenSync Netflix Player Bridge (Inline)
                    // Guard against multiple injections
                    if (window.__OPENSYNC_NETFLIX_BRIDGE_LOADED__) {
                        console.log('[OpenSync Bridge] Netflix bridge already loaded, skipping');
                    } else {
                        window.__OPENSYNC_NETFLIX_BRIDGE_LOADED__ = true;
                        
                        try {
                            console.log('[OpenSync Bridge] Initializing Netflix Player Bridge...');
                            
                            // Track remote actions to avoid echo
                            let isRemoteAction = false;
                            let remoteActionTimer = null;
                            const REMOTE_ACTION_WINDOW = 1500;
                            
                            function setRemoteAction() {
                                isRemoteAction = true;
                                if (remoteActionTimer) clearTimeout(remoteActionTimer);
                                remoteActionTimer = setTimeout(() => {
                                    isRemoteAction = false;
                                }, REMOTE_ACTION_WINDOW);
                            }
                            
                            // Get Netflix player API - MUST use this for commands to avoid DRM issues
                            function getNetflixPlayer() {
                                try {
                                    const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI()?.videoPlayer;
                                    const sessionId = videoPlayer?.getAllPlayerSessionIds()[0];
                                    return videoPlayer?.getVideoPlayerBySessionId(sessionId);
                                } catch (e) { return null; }
                            }
                            
                            // Forward local video events to content script
                            function forwardVideoEvent(eventType, video) {
                                if (isRemoteAction) {
                                    console.log('[OpenSync Bridge] Ignoring ' + eventType + ' (remote action)');
                                    return;
                                }
                                
                                if (!video) return;
                                
                                const currentTime = video.currentTime;
                                const paused = video.paused;
                                const duration = video.duration;
                                
                                console.log('[OpenSync Bridge] Forwarding ' + eventType + ' at ' + currentTime?.toFixed(2) + 's');
                                
                                window.postMessage({
                                    source: 'OPENSYNC_BRIDGE',
                                    type: 'VIDEO_EVENT',
                                    event: eventType,
                                    payload: {
                                        currentTime: currentTime,
                                        duration: duration,
                                        paused: paused,
                                        isPlaying: !paused
                                    }
                                }, '*');
                            }
                            
                            // Set up event listeners on video element for detecting local user actions
                            let attachedVideo = null;
                            
                            function attachVideoListeners() {
                                const video = document.querySelector('video');
                                if (!video || video === attachedVideo) return;
                                
                                if (attachedVideo) {
                                    try {
                                        attachedVideo.removeEventListener('play', onVideoPlay);
                                        attachedVideo.removeEventListener('pause', onVideoPause);
                                        attachedVideo.removeEventListener('seeked', onVideoSeeked);
                                    } catch (e) {}
                                }
                                
                                console.log('[OpenSync Bridge] Attaching Netflix video event listeners');
                                video.addEventListener('play', onVideoPlay);
                                video.addEventListener('pause', onVideoPause);
                                video.addEventListener('seeked', onVideoSeeked);
                                attachedVideo = video;
                            }
                            
                            function onVideoPlay() {
                                forwardVideoEvent('play', attachedVideo);
                            }
                            
                            function onVideoPause() {
                                forwardVideoEvent('pause', attachedVideo);
                            }
                            
                            function onVideoSeeked() {
                                forwardVideoEvent('seek', attachedVideo);
                            }
                            
                            // Attach listeners now and re-check periodically until stable
                            attachVideoListeners();
                            let nfPollId = setInterval(() => {
                                attachVideoListeners();
                                if (attachedVideo && attachedVideo.isConnected) {
                                    clearInterval(nfPollId);
                                    nfPollId = null;
                                }
                            }, 2000);
                            
                            // Watch for video element swaps (SPA navigation)
                            new MutationObserver(() => {
                                if (attachedVideo && !attachedVideo.isConnected) {
                                    attachedVideo = null;
                                    attachVideoListeners();
                                    if (!nfPollId) {
                                        nfPollId = setInterval(() => {
                                            attachVideoListeners();
                                            if (attachedVideo && attachedVideo.isConnected) {
                                                clearInterval(nfPollId);
                                                nfPollId = null;
                                            }
                                        }, 2000);
                                    }
                                }
                            }).observe(document.body || document.documentElement, { childList: true, subtree: true });
                            
                            window.addEventListener('message', function(event) {
                                if (event.source !== window || !event.data || event.data.source !== 'OPENSYNC_CONTENT') return;
                                
                                const { type, payload } = event.data;
                                const player = getNetflixPlayer();
                                const video = document.querySelector('video');
                                
                                try {
                                    switch (type) {
                                        case 'SEEK':
                                            setRemoteAction();
                                            // Use Netflix API for seek - required to avoid DRM issues
                                            if (player) {
                                                player.seek(payload.time * 1000);
                                            }
                                            break;
                                        case 'PLAY':
                                            setRemoteAction();
                                            // Use Netflix API for play
                                            if (player) {
                                                player.play();
                                            }
                                            break;
                                        case 'PAUSE':
                                            setRemoteAction();
                                            // Use Netflix API for pause
                                            if (player) {
                                                player.pause();
                                            }
                                            break;
                                        case 'GET_STATE':
                                            if (video) {
                                                window.postMessage({
                                                    source: 'OPENSYNC_BRIDGE',
                                                    type: 'STATE',
                                                    payload: {
                                                        currentTime: video.currentTime,
                                                        duration: video.duration,
                                                        paused: video.paused
                                                    }
                                                }, '*');
                                            }
                                            break;
                                    }
                                } catch (e) { console.error('[OpenSync Bridge] Error:', e); }
                            });
                            
                            console.log('[OpenSync Bridge] Netflix Bridge Ready');
                            window.postMessage({ source: 'OPENSYNC_BRIDGE', type: 'READY', platform: 'netflix' }, '*');
                        } catch(e) { console.error('[OpenSync Bridge] Init failed:', e); }
                    }
                `);
            }
        },

        primevideo: {
            name: 'Prime Video',
            hostnames: ['primevideo.com', 'www.primevideo.com', 'amazon.com', 'www.amazon.com'],
            videoSelectors: [
                '.webPlayerSDKContainer video',
                '#dv-web-player video',
                '.rendererContainer video',
                '.atvwebplayersdk-overlays-container ~ div video',
                '[data-testid="webPlayer"] video',
                '.atvwebplayersdk-player-container video',
                '.webPlayerUIContainer video',
                'video[src*="primevideo"]',
                'video[src*="amazon"]',
                'video[src*="aiv-cdn"]',
                'video'
            ],
            useShadowDOM: true,
            quirks: {
                waitForReady: true,
                checkVisibility: true
            },
            // Prime Video Bridge Control
            controls: {
                play: () => sendBridgeCommand('PLAY'),
                pause: () => sendBridgeCommand('PAUSE'),
                seek: (time) => sendBridgeCommand('SEEK', { time })
            },
            init: () => {
                injectInlineScript(`
                    // OpenSync Prime Video Player Bridge (Inline)
                    // Guard against multiple injections
                    if (window.__OPENSYNC_PRIMEVIDEO_BRIDGE_LOADED__) {
                        console.log('[OpenSync Bridge] Prime Video bridge already loaded, skipping');
                    } else {
                        window.__OPENSYNC_PRIMEVIDEO_BRIDGE_LOADED__ = true;
                        
                    try {
                        console.log('[OpenSync Bridge] Initializing Prime Video Player Bridge...');
                        
                        // Track remote actions to avoid echo
                        let isRemoteAction = false;
                        let remoteActionTimer = null;
                        const REMOTE_ACTION_WINDOW = 2000;
                        
                        function setRemoteAction() {
                            isRemoteAction = true;
                            if (remoteActionTimer) clearTimeout(remoteActionTimer);
                            remoteActionTimer = setTimeout(() => {
                                isRemoteAction = false;
                            }, REMOTE_ACTION_WINDOW);
                        }
                        
                        function getMainVideoElement() {
                            // Find the main content video (not ads/previews)
                            const allVideos = document.querySelectorAll('video');
                            let bestVideo = null;
                            let bestScore = 0;
                            
                            for (const v of allVideos) {
                                let score = 0;
                                
                                if (v.src || v.srcObject) score += 10;
                                if (v.duration > 60) score += 30;
                                if (v.duration > 300) score += 20;
                                if (v.currentTime > 0) score += 10;
                                
                                const rect = v.getBoundingClientRect();
                                if (rect.width > 400 && rect.height > 200) score += 20;
                                if (rect.width > 800) score += 10;
                                if (rect.top < window.innerHeight && rect.bottom > 0) score += 5;
                                
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestVideo = v;
                                }
                            }
                            
                            return bestVideo || document.querySelector('video');
                        }
                        
                        // Forward local video events to content script
                        function forwardVideoEvent(eventType, video) {
                            if (isRemoteAction) {
                                console.log('[OpenSync Bridge] Ignoring ' + eventType + ' (remote action)');
                                return;
                            }
                            
                            if (!video) return;
                            
                            const currentTime = video.currentTime;
                            const paused = video.paused;
                            const duration = video.duration;
                            
                            console.log('[OpenSync Bridge] Forwarding ' + eventType + ' at ' + currentTime?.toFixed(2) + 's');
                            
                            window.postMessage({
                                source: 'OPENSYNC_BRIDGE',
                                type: 'VIDEO_EVENT',
                                event: eventType,
                                payload: {
                                    currentTime: currentTime,
                                    duration: duration,
                                    paused: paused,
                                    isPlaying: !paused
                                }
                            }, '*');
                        }
                        
                        // Set up event listeners on video elements
                        let attachedVideos = new Set();
                        
                        function attachVideoListeners() {
                            const allVideos = document.querySelectorAll('video');
                            
                            for (const video of allVideos) {
                                if (attachedVideos.has(video)) continue;
                                
                                console.log('[OpenSync Bridge] Attaching Prime Video event listeners');
                                
                                video.addEventListener('play', function() {
                                    forwardVideoEvent('play', this);
                                });
                                video.addEventListener('pause', function() {
                                    forwardVideoEvent('pause', this);
                                });
                                video.addEventListener('seeked', function() {
                                    forwardVideoEvent('seek', this);
                                });
                                video.addEventListener('playing', function() {
                                    forwardVideoEvent('playing', this);
                                });
                                
                                attachedVideos.add(video);
                            }
                        }
                        
                        // Attach listeners now and re-check until stable
                        attachVideoListeners();
                        let pvPollId = setInterval(() => {
                            attachVideoListeners();
                            if (attachedVideos.size > 0) {
                                clearInterval(pvPollId);
                                pvPollId = null;
                            }
                        }, 2000);
                        
                        // Watch for dynamically added videos (replaces interval for ongoing detection)
                        const observer = new MutationObserver(() => {
                            attachVideoListeners();
                        });
                        observer.observe(document.body || document.documentElement, {
                            childList: true,
                            subtree: true
                        });
                        
                        window.addEventListener('message', function(event) {
                            if (event.source !== window || !event.data || event.data.source !== 'OPENSYNC_CONTENT') return;
                            
                            const { type, payload } = event.data;
                            const video = getMainVideoElement();
                            
                            if (!video) {
                                console.warn('[OpenSync Bridge] No video element found');
                                return;
                            }
                            
                            try {
                                switch (type) {
                                    case 'SEEK':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Seeking to', payload.time);
                                        video.currentTime = payload.time;
                                        break;
                                    case 'PLAY':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Playing');
                                        video.play().catch(e => console.warn('[OpenSync Bridge] Play failed:', e));
                                        break;
                                    case 'PAUSE':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Pausing');
                                        video.pause();
                                        break;
                                    case 'GET_STATE':
                                        window.postMessage({
                                            source: 'OPENSYNC_BRIDGE',
                                            type: 'STATE',
                                            payload: {
                                                currentTime: video.currentTime,
                                                duration: video.duration,
                                                paused: video.paused
                                            }
                                        }, '*');
                                        break;
                                }
                            } catch (e) { 
                                console.error('[OpenSync Bridge] Command error:', e); 
                            }
                        });
                        
                        console.log('[OpenSync Bridge] Prime Video Bridge Ready');
                        window.postMessage({ source: 'OPENSYNC_BRIDGE', type: 'READY', platform: 'primevideo' }, '*');
                    } catch(e) { 
                        console.error('[OpenSync Bridge] Prime Video Init failed:', e); 
                    }
                    }
                `);
            }
        },

        youtube: {
            name: 'YouTube',
            hostnames: ['youtube.com', 'www.youtube.com', 'youtu.be'],
            videoSelectors: [
                'video.html5-main-video',
                'video'
            ],
            useShadowDOM: false,
            quirks: {
                waitForReady: true,
                minDuration: 5 // Skip very short clips/ads if possible
            }
        },

        global: {
            name: 'Global (Any Site)',
            hostnames: [], // Matches no hostname automatically - must be explicitly selected
            videoSelectors: [
                'video[src]',
                'video'
            ],
            useShadowDOM: true,
            quirks: {
                waitForReady: true,
                checkVisibility: true
            },
            // Global Bridge Control
            controls: {
                play: () => sendBridgeCommand('PLAY'),
                pause: () => sendBridgeCommand('PAUSE'),
                seek: (time) => sendBridgeCommand('SEEK', { time })
            },
            init: () => {
                injectInlineScript(`
                    // OpenSync Global Player Bridge (Inline)
                    // Guard against multiple injections
                    if (window.__OPENSYNC_GLOBAL_BRIDGE_LOADED__) {
                        console.log('[OpenSync Bridge] Global bridge already loaded, skipping');
                    } else {
                        window.__OPENSYNC_GLOBAL_BRIDGE_LOADED__ = true;
                        
                    // Works on any site by attaching to video elements
                    try {
                        console.log('[OpenSync Bridge] Initializing Global Player Bridge...');
                        
                        // Track remote actions to avoid echo
                        let isRemoteAction = false;
                        let remoteActionTimer = null;
                        const REMOTE_ACTION_WINDOW = 1500;
                        
                        function setRemoteAction() {
                            isRemoteAction = true;
                            if (remoteActionTimer) clearTimeout(remoteActionTimer);
                            remoteActionTimer = setTimeout(() => {
                                isRemoteAction = false;
                            }, REMOTE_ACTION_WINDOW);
                        }
                        
                        function getMainVideoElement() {
                            // Find the main content video
                            const allVideos = document.querySelectorAll('video');
                            let bestVideo = null;
                            let bestScore = 0;
                            
                            for (const v of allVideos) {
                                let score = 0;
                                
                                if (v.src || v.srcObject) score += 10;
                                if (v.duration > 60) score += 30;
                                if (v.duration > 300) score += 20;
                                if (v.currentTime > 0) score += 10;
                                
                                const rect = v.getBoundingClientRect();
                                if (rect.width > 400 && rect.height > 200) score += 20;
                                if (rect.width > 800) score += 10;
                                if (rect.top < window.innerHeight && rect.bottom > 0) score += 5;
                                
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestVideo = v;
                                }
                            }
                            
                            return bestVideo || document.querySelector('video');
                        }
                        
                        // Forward local video events to content script
                        function forwardVideoEvent(eventType, video) {
                            if (isRemoteAction) {
                                console.log('[OpenSync Bridge] Ignoring ' + eventType + ' (remote action)');
                                return;
                            }
                            
                            if (!video) return;
                            
                            const currentTime = video.currentTime;
                            const paused = video.paused;
                            const duration = video.duration;
                            
                            console.log('[OpenSync Bridge] Forwarding ' + eventType + ' at ' + currentTime?.toFixed(2) + 's');
                            
                            window.postMessage({
                                source: 'OPENSYNC_BRIDGE',
                                type: 'VIDEO_EVENT',
                                event: eventType,
                                payload: {
                                    currentTime: currentTime,
                                    duration: duration,
                                    paused: paused,
                                    isPlaying: !paused
                                }
                            }, '*');
                        }
                        
                        // Set up event listeners on video element
                        let attachedVideos = new Set();
                        
                        function attachVideoListeners() {
                            const allVideos = document.querySelectorAll('video');
                            
                            for (const video of allVideos) {
                                if (attachedVideos.has(video)) continue;
                                
                                console.log('[OpenSync Bridge] Attaching listeners to video element');
                                
                                video.addEventListener('play', function() {
                                    forwardVideoEvent('play', this);
                                });
                                video.addEventListener('pause', function() {
                                    forwardVideoEvent('pause', this);
                                });
                                video.addEventListener('seeked', function() {
                                    forwardVideoEvent('seek', this);
                                });
                                video.addEventListener('playing', function() {
                                    forwardVideoEvent('playing', this);
                                });
                                
                                attachedVideos.add(video);
                            }
                        }
                        
                        // Attach listeners now and re-check until stable
                        attachVideoListeners();
                        let glPollId = setInterval(() => {
                            attachVideoListeners();
                            if (attachedVideos.size > 0) {
                                clearInterval(glPollId);
                                glPollId = null;
                            }
                        }, 2000);
                        
                        // Watch for dynamically added videos (replaces interval for ongoing detection)
                        const observer = new MutationObserver(() => {
                            attachVideoListeners();
                        });
                        observer.observe(document.body || document.documentElement, {
                            childList: true,
                            subtree: true
                        });
                        
                        window.addEventListener('message', function(event) {
                            if (event.source !== window || !event.data || event.data.source !== 'OPENSYNC_CONTENT') return;
                            
                            const { type, payload } = event.data;
                            const video = getMainVideoElement();
                            
                            if (!video) {
                                console.warn('[OpenSync Bridge] No video element found');
                                return;
                            }
                            
                            try {
                                switch (type) {
                                    case 'SEEK':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Seeking to', payload.time);
                                        video.currentTime = payload.time;
                                        break;
                                    case 'PLAY':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Playing');
                                        video.play().catch(e => console.warn('[OpenSync Bridge] Play failed:', e));
                                        break;
                                    case 'PAUSE':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Pausing');
                                        video.pause();
                                        break;
                                    case 'GET_STATE':
                                        window.postMessage({
                                            source: 'OPENSYNC_BRIDGE',
                                            type: 'STATE',
                                            payload: {
                                                currentTime: video.currentTime,
                                                duration: video.duration,
                                                paused: video.paused
                                            }
                                        }, '*');
                                        break;
                                }
                            } catch (e) { 
                                console.error('[OpenSync Bridge] Command error:', e); 
                            }
                        });
                        
                        console.log('[OpenSync Bridge] Global Bridge Ready');
                        window.postMessage({ source: 'OPENSYNC_BRIDGE', type: 'READY', platform: 'global' }, '*');
                    } catch(e) { 
                        console.error('[OpenSync Bridge] Global Init failed:', e); 
                    }
                    }
                `);
            }
        },

        hotstar: {
            name: 'Disney+ Hotstar',
            hostnames: ['hotstar.com', 'www.hotstar.com'],
            videoSelectors: [
                '.player-base video',
                '.shaka-video-container video',
                '.bmpui-ui-videocontainer video',
                '#bitmovinplayer-video-player video',
                '.bmpui-container video',
                '.player-container video',
                'video[src]',
                'video'
            ],
            useShadowDOM: false,
            quirks: {
                waitForReady: true,
                checkVisibility: true
            },
            // Hotstar Bridge Control
            controls: {
                play: () => sendBridgeCommand('PLAY'),
                pause: () => sendBridgeCommand('PAUSE'),
                seek: (time) => sendBridgeCommand('SEEK', { time })
            },
            init: () => {
                injectInlineScript(`
                    // OpenSync Hotstar Player Bridge (Inline)
                    // Guard against multiple injections
                    if (window.__OPENSYNC_HOTSTAR_BRIDGE_LOADED__) {
                        console.log('[OpenSync Bridge] Hotstar bridge already loaded, skipping');
                    } else {
                        window.__OPENSYNC_HOTSTAR_BRIDGE_LOADED__ = true;
                        
                    try {
                        console.log('[OpenSync Bridge] Initializing Hotstar Player Bridge...');
                        
                        // Track remote actions to avoid echo
                        let isRemoteAction = false;
                        let remoteActionTimer = null;
                        const REMOTE_ACTION_WINDOW = 2000;
                        
                        function setRemoteAction() {
                            isRemoteAction = true;
                            if (remoteActionTimer) clearTimeout(remoteActionTimer);
                            remoteActionTimer = setTimeout(() => {
                                isRemoteAction = false;
                            }, REMOTE_ACTION_WINDOW);
                        }
                        
                        function getMainVideoElement() {
                            // Find the main content video (not ads/previews)
                            const allVideos = document.querySelectorAll('video');
                            let bestVideo = null;
                            let bestScore = 0;
                            
                            for (const v of allVideos) {
                                let score = 0;
                                
                                if (v.src || v.srcObject) score += 10;
                                if (v.duration > 60) score += 30;
                                if (v.duration > 300) score += 20;
                                if (v.currentTime > 0) score += 10;
                                
                                const rect = v.getBoundingClientRect();
                                if (rect.width > 400 && rect.height > 200) score += 20;
                                if (rect.width > 800) score += 10;
                                if (rect.top < window.innerHeight && rect.bottom > 0) score += 5;
                                
                                if (score > bestScore) {
                                    bestScore = score;
                                    bestVideo = v;
                                }
                            }
                            
                            if (bestVideo) {
                                console.log('[OpenSync Bridge] Selected video with score', bestScore,
                                    'duration:', bestVideo.duration?.toFixed(0),
                                    'currentTime:', bestVideo.currentTime?.toFixed(2));
                            }
                            
                            return bestVideo || document.querySelector('video');
                        }
                        
                        // Try to get Bitmovin player API if available
                        function getBitmovinPlayer() {
                            try {
                                if (window.bitmovin && window.bitmovin.player) {
                                    const players = window.bitmovin.player.Player.getPlayers();
                                    if (players && players.length > 0) {
                                        return players[0];
                                    }
                                }
                            } catch (e) {}
                            return null;
                        }
                        
                        // Forward local video events to content script
                        function forwardVideoEvent(eventType, video, bitmovinPlayer) {
                            if (isRemoteAction) {
                                console.log('[OpenSync Bridge] Ignoring ' + eventType + ' (remote action)');
                                return;
                            }
                            
                            let currentTime, paused, duration;
                            if (bitmovinPlayer) {
                                try {
                                    currentTime = bitmovinPlayer.getCurrentTime();
                                    paused = bitmovinPlayer.isPaused();
                                    duration = bitmovinPlayer.getDuration();
                                } catch (e) {
                                    if (video) {
                                        currentTime = video.currentTime;
                                        paused = video.paused;
                                        duration = video.duration;
                                    }
                                }
                            } else if (video) {
                                currentTime = video.currentTime;
                                paused = video.paused;
                                duration = video.duration;
                            }
                            
                            console.log('[OpenSync Bridge] Forwarding ' + eventType + ' at ' + currentTime?.toFixed(2) + 's');
                            
                            window.postMessage({
                                source: 'OPENSYNC_BRIDGE',
                                type: 'VIDEO_EVENT',
                                event: eventType,
                                payload: {
                                    currentTime: currentTime,
                                    duration: duration,
                                    paused: paused,
                                    isPlaying: !paused
                                }
                            }, '*');
                        }
                        
                        // Set up event listeners on video element
                        let attachedVideo = null;
                        let bitmovinEventsAttached = false;
                        
                        function attachVideoListeners() {
                            const video = getMainVideoElement();
                            const bitmovinPlayer = getBitmovinPlayer();
                            
                            // Attach Bitmovin player event listeners if available
                            if (bitmovinPlayer && !bitmovinEventsAttached) {
                                console.log('[OpenSync Bridge] Attaching Bitmovin player event listeners');
                                try {
                                    // Bitmovin player events
                                    bitmovinPlayer.on('play', () => forwardVideoEvent('play', video, bitmovinPlayer));
                                    bitmovinPlayer.on('paused', () => forwardVideoEvent('pause', video, bitmovinPlayer));
                                    bitmovinPlayer.on('seeked', () => forwardVideoEvent('seek', video, bitmovinPlayer));
                                    bitmovinPlayer.on('playing', () => forwardVideoEvent('playing', video, bitmovinPlayer));
                                    bitmovinEventsAttached = true;
                                    console.log('[OpenSync Bridge] Bitmovin events attached successfully');
                                } catch (e) {
                                    console.warn('[OpenSync Bridge] Failed to attach Bitmovin events:', e);
                                }
                            }
                            
                            // Also attach to video element as fallback
                            if (video && video !== attachedVideo) {
                                if (attachedVideo) {
                                    // Remove old listeners
                                    try {
                                        attachedVideo.removeEventListener('play', onVideoPlay);
                                        attachedVideo.removeEventListener('pause', onVideoPause);
                                        attachedVideo.removeEventListener('seeked', onVideoSeeked);
                                    } catch (e) {}
                                }
                                
                                console.log('[OpenSync Bridge] Attaching video element event listeners');
                                video.addEventListener('play', onVideoPlay);
                                video.addEventListener('pause', onVideoPause);
                                video.addEventListener('seeked', onVideoSeeked);
                                attachedVideo = video;
                            }
                        }
                        
                        function onVideoPlay() {
                            forwardVideoEvent('play', attachedVideo, getBitmovinPlayer());
                        }
                        
                        function onVideoPause() {
                            forwardVideoEvent('pause', attachedVideo, getBitmovinPlayer());
                        }
                        
                        function onVideoSeeked() {
                            forwardVideoEvent('seek', attachedVideo, getBitmovinPlayer());
                        }
                        
                        // Attach listeners now and re-check until stable
                        attachVideoListeners();
                        let hsPollId = setInterval(() => {
                            attachVideoListeners();
                            if (attachedVideo && attachedVideo.isConnected) {
                                clearInterval(hsPollId);
                                hsPollId = null;
                            }
                        }, 2000);
                        
                        // Watch for video element swaps (SPA navigation)
                        new MutationObserver(() => {
                            if (attachedVideo && !attachedVideo.isConnected) {
                                attachedVideo = null;
                                attachVideoListeners();
                                if (!hsPollId) {
                                    hsPollId = setInterval(() => {
                                        attachVideoListeners();
                                        if (attachedVideo && attachedVideo.isConnected) {
                                            clearInterval(hsPollId);
                                            hsPollId = null;
                                        }
                                    }, 2000);
                                }
                            }
                        }).observe(document.body || document.documentElement, { childList: true, subtree: true });
                        
                        window.addEventListener('message', function(event) {
                            if (event.source !== window || !event.data || event.data.source !== 'OPENSYNC_CONTENT') return;
                            
                            const { type, payload } = event.data;
                            const video = getMainVideoElement();
                            const bitmovinPlayer = getBitmovinPlayer();
                            
                            if (!video && !bitmovinPlayer) {
                                console.warn('[OpenSync Bridge] No video/player found');
                                return;
                            }
                            
                            try {
                                switch (type) {
                                    case 'SEEK':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Seeking to', payload.time, '(from', video?.currentTime?.toFixed(2), ')');
                                        if (bitmovinPlayer) {
                                            bitmovinPlayer.seek(payload.time);
                                        } else if (video) {
                                            video.currentTime = payload.time;
                                        }
                                        break;
                                    case 'PLAY':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Playing at', video?.currentTime?.toFixed(2));
                                        if (bitmovinPlayer) {
                                            bitmovinPlayer.play();
                                        } else if (video) {
                                            video.play().catch(e => console.warn('[OpenSync Bridge] Play failed:', e));
                                        }
                                        break;
                                    case 'PAUSE':
                                        setRemoteAction();
                                        console.log('[OpenSync Bridge] Pausing at', video?.currentTime?.toFixed(2));
                                        if (bitmovinPlayer) {
                                            bitmovinPlayer.pause();
                                        } else if (video) {
                                            video.pause();
                                        }
                                        break;
                                    case 'GET_STATE':
                                        const v = video || (bitmovinPlayer ? { 
                                            currentTime: bitmovinPlayer.getCurrentTime(), 
                                            duration: bitmovinPlayer.getDuration(),
                                            paused: bitmovinPlayer.isPaused()
                                        } : null);
                                        if (v) {
                                            window.postMessage({
                                                source: 'OPENSYNC_BRIDGE',
                                                type: 'STATE',
                                                payload: {
                                                    currentTime: v.currentTime,
                                                    duration: v.duration,
                                                    paused: v.paused
                                                }
                                            }, '*');
                                        }
                                        break;
                                }
                            } catch (e) { 
                                console.error('[OpenSync Bridge] Command error:', e); 
                            }
                        });
                        
                        console.log('[OpenSync Bridge] Hotstar Bridge Ready');
                        window.postMessage({ source: 'OPENSYNC_BRIDGE', type: 'READY', platform: 'hotstar' }, '*');
                    } catch(e) { 
                        console.error('[OpenSync Bridge] Hotstar Init failed:', e); 
                    }
                    }
                `);
            }
        }
    };

    // Trusted domains for automatic same-platform navigation. These are
    // matched as exact hosts or subdomains, never as arbitrary substrings.
    const platformDomains = {
        youtube: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
        netflix: ['netflix.com'],
        primevideo: [
            'primevideo.com',
            'amazon.com',
            'amazon.co.uk',
            'amazon.de',
            'amazon.in',
            'amazon.co.jp',
            'amazon.ca',
            'amazon.com.au',
            'amazon.fr',
            'amazon.it',
            'amazon.es',
            'amazon.com.br',
            'amazon.com.mx',
            'amazon.sg',
            'amazon.ae',
            'amazon.sa',
            'amazon.se',
            'amazon.pl',
            'amazon.nl'
        ],
        hotstar: ['hotstar.com'],
        global: []
    };

    let bridgeReadyPlatform = null;

    function markBridgeReady(platform) {
        if (!platforms[platform]) return;
        bridgeReadyPlatform = platform;
        console.log(`[OpenSync] Bridge ready for ${platform}`);
    }

    function isBridgeReady(platform) {
        return !!platform && bridgeReadyPlatform === platform;
    }

    function normalizeHostname(hostname) {
        return String(hostname || '').toLowerCase().replace(/\.$/, '');
    }

    function hostMatchesDomain(hostname, domain) {
        const host = normalizeHostname(hostname);
        return host === domain || host.endsWith('.' + domain);
    }

    function isUrlAllowedForPlatform(platform, urlValue) {
        const domains = platformDomains[platform];
        if (!domains) return false;

        try {
            const url = new URL(urlValue);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
            return domains.some((domain) => hostMatchesDomain(url.hostname, domain));
        } catch (error) {
            return false;
        }
    }

    // Find video using platform-specific selectors
    function findVideoForPlatform(platform) {
        const config = platforms[platform];
        if (!config) {
            console.warn('[OpenSync] Unknown platform:', platform);
            return findGenericVideo();
        }

        console.log(`[OpenSync] Finding video for ${config.name}...`);

        let bestVideo = null;
        let bestScore = 0;
        let bestSelector = null;

        // Try each selector and score all matching videos
        for (const selector of config.videoSelectors) {
            // First try regular DOM
            let videos = Array.from(document.querySelectorAll(selector));

            // Also search in shadow DOMs if enabled
            if (config.useShadowDOM) {
                videos = [...videos, ...findVideosInShadowDOM(selector)];
            }

            for (const video of videos) {
                const score = scoreVideo(video, config.quirks);
                if (score > bestScore) {
                    bestScore = score;
                    bestVideo = video;
                    bestSelector = selector;
                }
            }
        }

        if (bestVideo) {
            console.log(`[OpenSync] Found ${config.name} video with selector: ${bestSelector}, score: ${bestScore}, duration: ${bestVideo.duration?.toFixed(0)}, currentTime: ${bestVideo.currentTime?.toFixed(2)}`);
            return bestVideo;
        }

        console.log(`[OpenSync] No valid video found for ${config.name}, falling back to generic`);
        return findGenericVideo();
    }

    // Search for videos inside shadow DOMs using TreeWalker for efficiency
    function findVideosInShadowDOM(selector) {
        const videos = [];
        const walker = document.createTreeWalker(
            document.documentElement,
            NodeFilter.SHOW_ELEMENT,
            { acceptNode: (node) => node.shadowRoot ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP }
        );

        let el;
        while ((el = walker.nextNode())) {
            try {
                const shadowVideos = el.shadowRoot.querySelectorAll(selector);
                videos.push(...shadowVideos);

                // One level of nested shadow roots
                const nested = el.shadowRoot.querySelectorAll('*');
                for (const n of nested) {
                    if (n.shadowRoot) {
                        videos.push(...n.shadowRoot.querySelectorAll(selector));
                    }
                }
            } catch (e) {
                // Access denied to shadow root
            }
        }

        return videos;
    }

    // Calculate a score for how likely this video is the main content
    function scoreVideo(video, quirks = {}) {
        if (!video) return -1;

        let score = 0;

        // Check if video has a source
        if (video.src || video.srcObject) {
            score += 10;
        } else if (video.querySelector && video.querySelector('source')) {
            score += 5;
        } else {
            return -1; // No source, not valid
        }

        // Check visibility
        try {
            const rect = video.getBoundingClientRect();
            if (rect.width > 400 && rect.height > 200) score += 20;
            if (rect.width > 800) score += 10;
            if (rect.top < window.innerHeight && rect.bottom > 0) score += 5;
            
            // Penalize very small videos (likely ads/previews)
            if (rect.width < 200 || rect.height < 100) {
                if (quirks.checkVisibility) return -1;
                score -= 20;
            }
        } catch (e) {}

        // Check duration - main content is usually longer
        if (video.duration && !isNaN(video.duration)) {
            if (video.duration > 300) score += 30;  // 5+ minutes
            else if (video.duration > 60) score += 20;  // 1+ minute
            else if (video.duration < 30 && quirks.minDuration > video.duration) {
                return -1; // Too short
            }
        }

        // Video that has been played is likely the one user cares about
        if (video.currentTime > 0) score += 15;
        
        // Check if video is ready
        if (quirks.waitForReady && video.readyState < 1) {
            score -= 10;
        }

        return score;
    }

    // Validate if video element is suitable for sync (wrapper for backwards compat)
    function isValidVideo(video, quirks = {}) {
        return scoreVideo(video, quirks) > 0;
    }

    // Generic video finder (fallback)
    function findGenericVideo() {
        const videos = document.querySelectorAll('video');
        let bestVideo = null;
        let bestScore = 0;

        for (const video of videos) {
            const score = scoreVideo(video, { checkVisibility: true });
            if (score > bestScore) {
                bestScore = score;
                bestVideo = video;
            }
        }

        if (bestVideo) {
            console.log(`[OpenSync] Found generic video, score: ${bestScore}, duration: ${bestVideo.duration?.toFixed(0)}, currentTime: ${bestVideo.currentTime?.toFixed(2)}`);
            return bestVideo;
        }

        return videos[0] || null;
    }

    // Detect platform from current URL
    function detectPlatform() {
        const hostname = window.location.hostname.toLowerCase();

        for (const [key, domains] of Object.entries(platformDomains)) {
            if (domains.length > 0 && domains.some((domain) => hostMatchesDomain(hostname, domain))) {
                console.log(`[OpenSync] Auto-detected platform: ${platforms[key].name}`);
                return key;
            }
        }

        return null;
    }

    // Get platform config
    function getPlatformConfig(platform) {
        return platforms[platform] || null;
    }

    // Get platform display name
    function getPlatformName(platform) {
        return platforms[platform]?.name || 'Unknown';
    }

    // Check if current site matches selected platform
    function isOnCorrectPlatform(platform) {
        const domains = platformDomains[platform];
        if (!domains) return true; // Unknown platform, allow
        if (domains.length === 0) return true; // Global mode works everywhere

        const hostname = window.location.hostname.toLowerCase();
        return domains.some((domain) => hostMatchesDomain(hostname, domain));
    }

    return {
        findVideoForPlatform,
        detectPlatform,
        getPlatformConfig,
        getPlatformName,
        isOnCorrectPlatform,
        isUrlAllowedForPlatform,
        markBridgeReady,
        isBridgeReady,
        getController,
        platforms
    };

    // --- Helpers for Bridge Communication ---

    // Get controller for platform
    function getController(platform) {
        return platforms[platform];
    }

    // Inject a script into the page context (Inline fallback for Firefox)
    function injectInlineScript(code) {
        const script = document.createElement('script');
        script.textContent = code;
        (document.head || document.documentElement).appendChild(script);
        script.remove();
        console.log(`[OpenSync] Injected inline bridge`);
    }

    // Inject a script into the page context (File based - kept for reference)
    function injectScript(path) {
        try {
            const script = document.createElement('script');
            script.src = browser.runtime.getURL(path);
            script.onload = () => script.remove();
            (document.head || document.documentElement).appendChild(script);
            console.log(`[OpenSync] Injected ${path}`);
        } catch (e) {
            console.error('[OpenSync] Injection failed:', e);
        }
    }

    // Send command to the page-level bridge
    function sendBridgeCommand(type, payload = {}) {
        window.postMessage({
            source: 'OPENSYNC_CONTENT',
            type,
            payload
        }, '*');
    }
})();

// Make available globally
window.OpenSyncPlatformControllers = OpenSyncPlatformControllers;
