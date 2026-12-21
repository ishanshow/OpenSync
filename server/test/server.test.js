'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const WebSocket = require('ws');

const TEST_PORT = 34000 + Math.floor(Math.random() * 1000);
const WS_URL = `ws://127.0.0.1:${TEST_PORT}`;
const HEALTH_URL = `http://127.0.0.1:${TEST_PORT}/health`;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

let server;

function getHealth(path = '/health') {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${TEST_PORT}${path}`, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    parsed._statusCode = res.statusCode;
                    parsed._headers = res.headers;
                    resolve(parsed);
                } catch (error) {
                    reject(error);
                }
            });
        }).on('error', reject);
    });
}

async function waitForHealth(timeout = 8000) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeout) {
        try {
            const health = await getHealth();
            if (health.status === 'ok') return;
        } catch (error) {
            // Server still starting.
        }
        await sleep(100);
    }

    throw new Error('Server did not start in time');
}

class Client {
    constructor() {
        this.ws = new WebSocket(WS_URL);
        this.messages = [];
        this.waiters = [];
        this.opened = new Promise((resolve, reject) => {
            this.ws.on('open', resolve);
            this.ws.on('error', reject);
        });
        this.ws.on('message', data => this.onMessage(JSON.parse(data.toString())));
    }

    onMessage(message) {
        this.messages.push(message);

        for (const waiter of [...this.waiters]) {
            if (!waiter.match(message)) continue;
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            clearTimeout(waiter.timer);
            waiter.resolve(message);
        }
    }

    async open() {
        await this.opened;
        return this;
    }

    send(type, payload = {}) {
        this.ws.send(JSON.stringify({ type, payload, timestamp: Date.now() }));
    }

    waitFor(match, label = 'message', timeout = 3000) {
        const predicate = typeof match === 'string' ? (message => message.type === match) : match;
        const typeLabel = typeof match === 'string' ? match : label;
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);

        return new Promise((resolve, reject) => {
            const waiter = { match: predicate, resolve };
            waiter.timer = setTimeout(() => {
                this.waiters.splice(this.waiters.indexOf(waiter), 1);
                reject(new Error(`Timed out waiting for ${typeLabel}`));
            }, timeout);
            this.waiters.push(waiter);
        });
    }

    close() {
        this.ws.close();
    }
}

async function createRoom(client, username, clientId) {
    client.send('CREATE_ROOM', { username, clientId });
    return client.waitFor('ROOM_CREATED');
}

async function joinRoom(client, roomCode, username, clientId) {
    client.send('JOIN_ROOM', { roomCode, username, clientId });
    return client.waitFor('ROOM_JOINED');
}

before(async () => {
    server = spawn(process.execPath, ['index.js'], {
        cwd: __dirname + '/..',
        env: {
            ...process.env,
            PORT: String(TEST_PORT),
            OPEN_SYNC_RECONNECT_GRACE_MS: '500',
            OPEN_SYNC_READY_TIMEOUT_MS: '800',
            OPEN_SYNC_EMPTY_ROOM_TTL_MS: '400'
        },
        stdio: 'ignore'
    });

    await waitForHealth();
});

after(async () => {
    if (server) server.kill();
    await sleep(100);
});

test('duplicate display names do not kick each other', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'SameName', 'client-host-1');
        await joinRoom(guest, created.payload.roomCode, 'SameName', 'client-guest-1');

        await sleep(150);

        assert.equal(host.ws.readyState, WebSocket.OPEN);
        assert.equal(guest.ws.readyState, WebSocket.OPEN);
    } finally {
        host.close();
        guest.close();
    }
});

test('URL change, readiness, and playback relay', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'Host', 'client-host-2');
        await joinRoom(guest, created.payload.roomCode, 'Guest', 'client-guest-2');

        host.send('URL_CHANGE', {
            url: 'https://www.netflix.com/watch/123',
            currentTime: 12,
            platform: 'netflix'
        });

        const urlChange = await guest.waitFor('URL_CHANGE');
        assert.equal(urlChange.payload.syncTime, 12);

        guest.send('VIDEO_READY', {});
        host.send('VIDEO_READY', {});
        const allReady = await host.waitFor('ALL_READY');
        assert.equal(allReady.payload.currentTime, 12);

        guest.messages = [];
        host.send('PLAY', { currentTime: 15 });
        const play = await guest.waitFor('PLAY');
        assert.equal(play.payload.currentTime, 15);
    } finally {
        host.close();
        guest.close();
    }
});

test('host transfers after a host disconnect', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'Host', 'client-host-3');
        await joinRoom(guest, created.payload.roomCode, 'Guest', 'client-guest-3');

        host.close();

        const hostChanged = await guest.waitFor('HOST_CHANGED', 'HOST_CHANGED', 3000);
        assert.equal(hostChanged.payload.username, 'Guest');
        assert.equal(typeof hostChanged.payload.participantId, 'string');
        assert.ok(hostChanged.payload.participantId.length > 0);
    } finally {
        guest.close();
    }
});

test('reconnecting host keeps host ownership within grace', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'ReconnectHost', 'client-host-4');
        await joinRoom(guest, created.payload.roomCode, 'Guest', 'client-guest-4');

        host.close();
        await sleep(100);

        const reconnectedHost = await new Client().open();
        const rejoined = await joinRoom(
            reconnectedHost,
            created.payload.roomCode,
            'ReconnectHost',
            'client-host-4'
        );

        assert.equal(rejoined.payload.isHost, true);
        assert.equal(rejoined.payload.isReconnection, true);

        reconnectedHost.close();
    } finally {
        host.close();
        guest.close();
    }
});

test('switching rooms leaves no ghost room', async () => {
    // Let earlier tests finish their reconnect grace and room-emptying timers.
    await sleep(1200);
    const before = await getHealth();

    const client = await new Client().open();

    try {
        const first = await createRoom(client, 'Switcher', 'client-switch-1');
        client.messages = [];
        const second = await createRoom(client, 'Switcher', 'client-switch-1');

        assert.notEqual(first.payload.roomCode, second.payload.roomCode);
        await sleep(700);

        const health = await getHealth();
        assert.ok(
            health.rooms <= before.rooms + 1,
            `expected the old room to be cleaned, before=${before.rooms}, after=${health.rooms}`
        );
    } finally {
        client.close();
    }
});

test('only the host can change the room video', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'Host', 'client-host-6');
        await joinRoom(guest, created.payload.roomCode, 'Guest', 'client-guest-6');

        guest.send('URL_CHANGE', {
            url: 'https://example.com/phishing',
            currentTime: 0,
            platform: 'netflix'
        });

        const denied = await guest.waitFor('ACTION_DENIED');
        assert.equal(denied.payload.action, 'URL_CHANGE');
        assert.equal(host.messages.some(message => message.type === 'URL_CHANGE'), false);
    } finally {
        host.close();
        guest.close();
    }
});

test('health endpoint ignores query strings and disables caching', async () => {
    const health = await getHealth('/health?probe=1');
    assert.equal(health._statusCode, 200);
    assert.equal(health.status, 'ok');
    assert.equal(health._headers['cache-control'], 'no-store');
});

test('full room still accepts a reconnecting or replacing session', async () => {
    const host = await new Client().open();
    const guests = [];
    let replacement = null;

    try {
        const created = await createRoom(host, 'FullHost', 'client-full-host');
        const roomCode = created.payload.roomCode;

        for (let i = 0; i < 31; i++) {
            const guest = await new Client().open();
            guests.push(guest);
            await joinRoom(guest, roomCode, `Guest${i}`, `client-full-guest-${i}`);
        }

        // The room is at MAX_CLIENTS_PER_ROOM (32). Replacing an existing
        // session must still work instead of returning "Room is full".
        replacement = await new Client().open();
        const rejoined = await joinRoom(replacement, roomCode, 'Guest0', 'client-full-guest-0');
        assert.equal(rejoined.payload.isReconnection, true);
        assert.equal(rejoined.payload.roomCode, roomCode);

        // A brand-new participant is still rejected while the room is full.
        const extra = await new Client().open();
        extra.send('JOIN_ROOM', { roomCode, username: 'Extra', clientId: 'client-full-extra' });
        const error = await extra.waitFor('ROOM_ERROR');
        assert.equal(error.payload.message, 'Room is full');
        extra.close();
    } finally {
        if (replacement) replacement.close();
        guests.forEach(guest => guest.close());
        host.close();
    }
});

test('malformed control payloads do not crash the server', async () => {
    const host = await new Client().open();
    const guest = await new Client().open();

    try {
        const created = await createRoom(host, 'Host', 'client-host-5');
        await joinRoom(guest, created.payload.roomCode, 'Guest', 'client-guest-5');

        host.send('FORCE_SYNC', {});
        host.send('PLAY', {});
        host.send('SEEK', { currentTime: 'not-a-number' });

        await sleep(150);

        const health = await getHealth();
        assert.equal(health.status, 'ok');
    } finally {
        host.close();
        guest.close();
    }
});
