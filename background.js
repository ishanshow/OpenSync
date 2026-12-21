// OpenSync Background Script
// Handles extension lifecycle, tab identity, and session cleanup.

const DEFAULT_SERVER_URL = (typeof OpenSyncProtocol !== 'undefined' && OpenSyncProtocol.DEFAULT_SERVER_URL) ||
    'wss://opensync.onrender.com';

const KEEPALIVE_ALARM = 'opensync-server-keepalive';
const TAB_IDENTITIES_KEY = 'opensync_tab_identities';
const SESSION_KEYS = [
    'currentRoom',
    'opensync_room'
];
const REDIRECT_ARTIFACT_PREFIXES = [
    'opensync_redirect',
    'opensync_just_switched_url',
    'opensync_sync_time'
];

function normalizeServerUrl(value) {
    if (typeof OpenSyncProtocol !== 'undefined' && typeof OpenSyncProtocol.normalizeServerUrl === 'function') {
        return OpenSyncProtocol.normalizeServerUrl(value);
    }
    if (typeof value !== 'string') return null;

    let url = value.trim();
    if (!url) return null;

    url = url.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');

    // Be forgiving for local development: "localhost:3000" becomes ws://...
    if (!/^wss?:\/\//i.test(url) && /^[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(url)) {
        url = 'ws://' + url;
    }

    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
        return parsed.href.replace(/\/$/, '');
    } catch (error) {
        return null;
    }
}

function generateClientId() {
    try {
        return crypto.randomUUID();
    } catch (error) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }
}

function getHealthUrl(wsUrl) {
    return (wsUrl || DEFAULT_SERVER_URL)
        .replace(/^wss:\/\//, 'https://')
        .replace(/^ws:\/\//, 'http://') + '/health';
}

function preWarmServer() {
    browser.storage.local.get('serverUrl').then(data => {
        const url = getHealthUrl(normalizeServerUrl(data.serverUrl) || DEFAULT_SERVER_URL);
        console.log('[OpenSync] Pre-warming server:', url);
        fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => {});
    }).catch(() => {});
}

async function ensureKeepaliveAlarm() {
    const existing = await browser.alarms.get(KEEPALIVE_ALARM);
    if (!existing) {
        browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 10 });
    }
}

// Serialize read-modify-write operations on the shared tab identity map so
// concurrent tabs cannot overwrite each other's entries.
let tabIdentityQueue = Promise.resolve();
function enqueueTabIdentityTask(task) {
    const run = tabIdentityQueue.then(task, task);
    tabIdentityQueue = run.then(() => {}, () => {});
    return run;
}

async function getTabIdentityMap() {
    const data = await browser.storage.local.get(TAB_IDENTITIES_KEY);
    const map = data[TAB_IDENTITIES_KEY];
    return map && typeof map === 'object' ? map : {};
}

async function getOrCreateTabIdentity(tabId) {
    if (tabId == null) return { tabId: null, clientId: generateClientId() };

    return enqueueTabIdentityTask(async () => {
        const map = await getTabIdentityMap();
        const key = String(tabId);

        if (!map[key] || !map[key].clientId) {
            map[key] = {
                clientId: generateClientId(),
                createdAt: Date.now()
            };
            await browser.storage.local.set({ [TAB_IDENTITIES_KEY]: map });
        }

        return {
            tabId,
            clientId: map[key].clientId
        };
    });
}

async function removeTabIdentity(tabId) {
    if (tabId == null) return;

    return enqueueTabIdentityTask(async () => {
        const map = await getTabIdentityMap();
        delete map[String(tabId)];
        await browser.storage.local.set({ [TAB_IDENTITIES_KEY]: map });
    });
}

async function removeRedirectKeysForTab(tabId) {
    const keys = [];

    if (tabId != null) {
        for (const prefix of REDIRECT_ARTIFACT_PREFIXES) {
            keys.push(`${prefix}_tab_${tabId}`);
        }
    }

    // Legacy global keys from before per-tab redirect state.
    keys.push(...REDIRECT_ARTIFACT_PREFIXES);

    await browser.storage.local.remove(keys).catch(() => {});
}

async function removeAllRedirectKeys() {
    const all = await browser.storage.local.get(null);
    const keys = Object.keys(all).filter(key =>
        REDIRECT_ARTIFACT_PREFIXES.some(prefix => key === prefix || key.startsWith(prefix + '_'))
    );

    if (keys.length > 0) {
        await browser.storage.local.remove(keys);
    }
}

async function clearStaleSessionOnStartup() {
    const identities = await getTabIdentityMap();
    if (Object.keys(identities).length > 0) {
        // Browser restarts invalidate the in-memory/background tab mapping.
        await browser.storage.local.remove(TAB_IDENTITIES_KEY);
    }

    await removeAllRedirectKeys();
    await browser.storage.local.remove(SESSION_KEYS);
}

function notifyPopupRoomDisconnected() {
    try {
        browser.runtime.sendMessage({ type: 'ROOM_DISCONNECTED' }).catch(() => {});
    } catch (error) {
        // No popup open.
    }
}

// Pre-warm on browser startup and extension install so the server is ready by
// the time the user needs it (Render free tier takes ~3 min to cold-start).
browser.runtime.onStartup.addListener(() => {
    clearStaleSessionOnStartup()
        .catch(() => {})
        .finally(() => {
            preWarmServer();
            ensureKeepaliveAlarm().catch(() => {});
        });
});

// Initialize extension
browser.runtime.onInstalled.addListener((details) => {
    console.log('OpenSync extension installed');

    browser.storage.local.get(['serverUrl', 'opensync_room']).then(existing => {
        if (!existing.serverUrl) {
            browser.storage.local.set({ serverUrl: DEFAULT_SERVER_URL }).catch(() => {});
        }

        // Sessions from the old sessionStorage-based tab model cannot be
        // claimed safely by the new tab-identity model.
        if (details.reason === 'update' && existing.opensync_room && !existing.opensync_room.tabId) {
            browser.storage.local.remove(SESSION_KEYS).catch(() => {});
            removeAllRedirectKeys().catch(() => {});
        }
    }).catch(() => {});

    ensureKeepaliveAlarm().catch(() => {});
    preWarmServer();
});

// Create/restore the periodic keepalive without resetting its countdown on
// every background event-page wake.
ensureKeepaliveAlarm().catch(() => {});

browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== KEEPALIVE_ALARM) return;

    browser.storage.local.get(['opensync_room', 'serverUrl']).then(data => {
        if (data.opensync_room) {
            const url = getHealthUrl(normalizeServerUrl(data.serverUrl) || DEFAULT_SERVER_URL);
            fetch(url, { signal: AbortSignal.timeout(10000) }).catch(() => {});
        }
    }).catch(() => {});
});

browser.tabs.onRemoved.addListener((tabId) => {
    (async () => {
        await removeTabIdentity(tabId);
        await removeRedirectKeysForTab(tabId);

        const data = await browser.storage.local.get(['opensync_room', 'currentRoom']);
        const room = data.opensync_room;

        if (room && room.tabId === tabId) {
            await browser.storage.local.remove(SESSION_KEYS);
            notifyPopupRoomDisconnected();
        }
    })().catch(() => {});
});

// Handle messages from popup and content scripts
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    switch (message.type) {
        case 'GET_TAB_ID': {
            const tabId = sender.tab && sender.tab.id != null ? sender.tab.id : null;
            getOrCreateTabIdentity(tabId)
                .then(identity => sendResponse(identity))
                .catch(() => sendResponse({ tabId, clientId: generateClientId() }));
            return true;
        }

        case 'GET_STATE':
            // Return current extension state
            browser.storage.local.get(['serverUrl', 'username', 'currentRoom']).then(data => {
                sendResponse({
                    serverUrl: normalizeServerUrl(data.serverUrl) || DEFAULT_SERVER_URL,
                    username: data.username,
                    currentRoom: data.currentRoom || null
                });
            }).catch(() => {
                sendResponse({
                    serverUrl: DEFAULT_SERVER_URL,
                    username: null,
                    currentRoom: null
                });
            });
            return true;

        case 'SET_ROOM':
            // Update current room in storage
            if (message.room && typeof message.room === 'object') {
                browser.storage.local.set({ currentRoom: message.room }).catch(() => {});
            }
            sendResponse({ success: true });
            return true;

        case 'LEAVE_ROOM':
            browser.storage.local.remove(SESSION_KEYS).catch(() => {});
            removeAllRedirectKeys().catch(() => {});
            sendResponse({ success: true });
            return true;

        case 'ROOM_DISCONNECTED': {
            const tabId = sender.tab && sender.tab.id != null ? sender.tab.id : null;
            removeRedirectKeysForTab(tabId).catch(() => {});
            // Keep the room entry so the popup can show an explicit
            // "Offline" state with a Leave button instead of silently
            // pretending the session vanished.
            notifyPopupRoomDisconnected();
            sendResponse({ success: true });
            return true;
        }

        case 'PARTICIPANT_UPDATE':
            browser.storage.local.get('currentRoom').then(data => {
                if (data.currentRoom) {
                    const room = {
                        ...data.currentRoom,
                        participants: message.count
                    };
                    browser.storage.local.set({ currentRoom: room });
                }
            }).catch(() => {});
            return false;

        case 'GET_ACTIVE_TAB':
            // Get current active tab info
            browser.tabs.query({ active: true, currentWindow: true }).then(tabs => {
                const tab = tabs[0];
                sendResponse({
                    tabId: tab ? tab.id : null,
                    url: tab ? tab.url : null
                });
            }).catch(() => {
                sendResponse({ tabId: null, url: null });
            });
            return true;

        case 'UPDATE_SERVER_URL': {
            const normalized = normalizeServerUrl(message.serverUrl);
            if (!normalized) {
                sendResponse({ success: false, error: 'Server URL must start with ws:// or wss://' });
                return true;
            }

            browser.storage.local.set({ serverUrl: normalized })
                .then(() => sendResponse({ success: true, serverUrl: normalized }))
                .catch(() => sendResponse({ success: false, error: 'Failed to save server URL' }));
            return true;
        }

        default:
            return false;
    }
});

console.log('OpenSync background script loaded');
