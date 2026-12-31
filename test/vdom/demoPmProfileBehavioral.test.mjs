import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const PROFILE_SRC = readFileSync(
	path.resolve('demo/public/pm/profile.js'),
	'utf8',
);

function makeStorage(seed = {}) {
	const map = new Map(Object.entries(seed));
	return {
		map,
		getItem: (k) => map.get(String(k)) ?? null,
		setItem: (k, v) => map.set(String(k), String(v)),
		removeItem: (k) => map.delete(String(k)),
		clear: () => map.clear(),
		key: (i) => [...map.keys()][i] ?? null,
		get length() {
			return map.size;
		},
	};
}

function runProfile({ search = '', local = {}, session = {} } = {}) {
	const localStorage = makeStorage(local);
	const sessionStorage = makeStorage(session);
	const listeners = new Map();
	const sandbox = {
		URLSearchParams,
		Date,
		location: { search },
		localStorage,
		sessionStorage,
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(PROFILE_SRC, sandbox, {
		filename: 'demo/public/pm/profile.js',
	});
	return {
		profile: sandbox.PMProfile,
		localStorage,
		sessionStorage,
		emit(type) {
			for (const fn of listeners.get(type) ?? []) fn();
		},
	};
}

test('PMProfile defaults to normal mode and supports ?tor / ?notor overrides', () => {
	const normal = runProfile();
	assert.equal(normal.profile.tor, false);
	assert.equal(normal.profile.id, '');
	assert.equal(normal.profile.sessionKey('tabs'), 'tabs');
	assert.equal(normal.profile.storeName('stompConfig'), 'stompConfig');
	assert.equal(normal.profile.storage, normal.localStorage);

	const viaQuery = runProfile({ search: '?tor=1' });
	assert.equal(viaQuery.profile.tor, true);
	assert.equal(viaQuery.profile.id, 'tor');
	assert.equal(viaQuery.sessionStorage.getItem(viaQuery.profile.TAB_KEY), '1');
	assert.equal(viaQuery.profile.sessionKey('tabs'), 'tabs|tor');
	assert.equal(viaQuery.profile.storeName('stompConfig'), 'stompConfig|tor');

	const notor = runProfile({
		search: '?notor',
		local: { 'stomp-demo:tor': '1' },
		session: { 'stomp-demo:tab-tor': '1' },
	});
	assert.equal(notor.profile.tor, false);
	assert.equal(notor.sessionStorage.getItem(notor.profile.TAB_KEY), null);
});

test('PMProfile Tor storage overlays localStorage without leaking writes or omnibox visits', () => {
	const { profile, localStorage } = runProfile({
		search: '?tor=1',
		local: {
			theme: 'dark',
			'omnibox:visits': '["https://secret.example"]',
			bookmarks: '["a"]',
		},
	});

	assert.equal(profile.storage.getItem('theme'), 'dark');
	assert.equal(profile.storage.getItem('omnibox:visits'), null);
	assert.equal(profile.storage.length, 2);

	profile.storage.setItem('theme', 'light');
	profile.storage.setItem('torOnly', 'yes');
	profile.storage.removeItem('bookmarks');

	assert.equal(profile.storage.getItem('theme'), 'light');
	assert.equal(profile.storage.getItem('torOnly'), 'yes');
	assert.equal(profile.storage.getItem('bookmarks'), null);
	assert.equal(profile.storage.length, 2);
	// Underlying localStorage is untouched.
	assert.equal(localStorage.getItem('theme'), 'dark');
	assert.equal(localStorage.getItem('torOnly'), null);
	assert.equal(localStorage.getItem('bookmarks'), '["a"]');

	profile.storage.clear();
	assert.equal(profile.storage.length, 0);
	assert.equal(localStorage.getItem('theme'), 'dark');
});

test('PMProfile manages fresh vs continuing Tor sessions, pagehide timestamp, and live setTor', () => {
	const fresh = runProfile({
		search: '?tor=1',
		session: {
			'tabs|tor': 'old',
			'keep-normal': 'ok',
			'stomp-demo:left|tor': String(Date.now() - 60_000),
		},
	});
	assert.equal(fresh.profile.continuing, false);
	assert.equal(fresh.sessionStorage.getItem('tabs|tor'), null);
	assert.equal(fresh.sessionStorage.getItem('keep-normal'), 'ok');

	const cont = runProfile({
		search: '?tor=1',
		session: {
			'tabs|tor': 'kept',
			'stomp-demo:left|tor': String(Date.now() - 1000),
		},
	});
	assert.equal(cont.profile.continuing, true);
	assert.equal(cont.sessionStorage.getItem('tabs|tor'), 'kept');
	assert.equal(cont.sessionStorage.getItem('stomp-demo:left|tor'), null);

	cont.emit('pagehide');
	assert.ok(Number(cont.sessionStorage.getItem('stomp-demo:left|tor')) > 0);

	// Live toggle updates id, tor flag, storage, TOR_KEY, and TAB_KEY.
	assert.equal(cont.profile.setTor(false), false);
	assert.equal(cont.profile.id, '');
	assert.equal(cont.localStorage.getItem(cont.profile.TOR_KEY), '0');
	assert.equal(cont.sessionStorage.getItem(cont.profile.TAB_KEY), null);
	assert.equal(cont.profile.storage, cont.localStorage);

	assert.equal(cont.profile.setTor(true), true);
	assert.equal(cont.profile.id, 'tor');
	assert.equal(cont.localStorage.getItem(cont.profile.TOR_KEY), '1');
	assert.equal(cont.sessionStorage.getItem(cont.profile.TAB_KEY), '1');
});
