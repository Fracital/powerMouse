import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w514-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('RealmEnvironment.fetch emits network events, honors credentials omit, and propagates AbortSignal', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const events = [];
		const seenHeaders = [];
		let fetchCalls = 0;

		const env = new mod.RealmEnvironment({
			url: 'https://app.example/start',
			network: {
				onNetworkEvent: (ev) => events.push(ev),
				fetch: async (url, init) => {
					fetchCalls++;
					seenHeaders.push(new Headers(init?.headers).get('cookie'));
					if (url.endsWith('/fail')) {
						throw new Error('boom');
					}
					if (url.endsWith('/hang')) {
						return new Promise((_, reject) => {
							init?.signal?.addEventListener('abort', () => {
								reject(init.signal.reason ?? new Error('aborted'));
							});
						});
					}
					const headers = new Headers({ 'set-cookie': 'srv=1; Path=/' });
					return new Response('ok', { status: 201, headers });
				},
			},
		});

		env.cookieJar.setCookie(
			'sid=abc; Path=/',
			new URL('https://app.example/start'),
		);

		const res = await env.fetch('/ok');
		assert.equal(res.status, 201);
		assert.equal(seenHeaders[0], 'sid=abc');
		assert.equal(
			env.cookieJar.getCookieHeader(new URL('https://app.example/')),
			'sid=abc; srv=1',
		);
		assert.deepEqual(
			events.map((e) => e.type),
			['requestWillBeSent', 'responseReceived', 'loadingFinished'],
		);
		assert.equal(events[1].status, 201);
		assert.equal(events[0].requestId, events[2].requestId);

		// credentials: 'omit' skips both Cookie header and Set-Cookie capture.
		await env.fetch('/ok?omit=1', { credentials: 'omit' });
		assert.equal(seenHeaders[1], null);
		env.cookieJar.clear?.();
		const envOmit = new mod.RealmEnvironment({
			url: 'https://app.example/',
			network: {
				fetch: async () =>
					new Response('ok', {
						status: 200,
						headers: new Headers({ 'set-cookie': 'drop=1; Path=/' }),
					}),
			},
		});
		await envOmit.fetch('/x', { credentials: 'omit' });
		assert.equal(envOmit.stats().cookieCount, 0);
		envOmit.dispose();

		// Rejected fetch emits loadingFailed and clears activeAborts.
		const beforeFail = events.length;
		await assert.rejects(() => env.fetch('/fail'), /boom/);
		assert.deepEqual(
			events.slice(beforeFail).map((e) => e.type),
			['requestWillBeSent', 'loadingFailed'],
		);
		assert.equal(events[events.length - 1].errorText, 'boom');
		assert.equal(env.stats().activeAborts, 0);

		// Pre-aborted external signal throws AbortError without calling transport.
		const preAborted = new AbortController();
		preAborted.abort();
		const callsBefore = fetchCalls;
		await assert.rejects(
			() => env.fetch('/ok', { signal: preAborted.signal }),
			(err) => err?.name === 'AbortError',
		);
		assert.equal(fetchCalls, callsBefore);
		assert.equal(env.stats().activeAborts, 0);

		// Live external signal aborts the inner transport signal.
		const live = new AbortController();
		const hangPromise = env.fetch('/hang', { signal: live.signal });
		assert.equal(env.stats().activeAborts, 1);
		live.abort(new Error('caller-cancelled'));
		await assert.rejects(() => hangPromise, /caller-cancelled/);
		assert.equal(env.stats().activeAborts, 0);

		env.dispose();
	} finally {
		await cleanup();
	}
});

test('RealmEnvironment untrack connections on close event, closed promise settle, and ignores throwing addEventListener', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const disposeClosed = [];
		const listeners = new Map();
		let resolveWt;
		let rejectEs;

		const env = new mod.RealmEnvironment({
			url: 'https://app.example/',
			network: {
				WebSocket: class {
					constructor(url) {
						this.url = url;
						listeners.set(url, []);
					}
					addEventListener(type, fn) {
						if (type === 'close') {
							if (this.url.endsWith('/throw-add')) {
								throw new Error('no listeners');
							}
							listeners.get(this.url).push(fn);
						}
					}
					close() {
						disposeClosed.push(this.url);
					}
				},
				WebTransport: class {
					constructor(url) {
						this.url = url;
						this.closed = new Promise((resolve) => {
							resolveWt = resolve;
						});
					}
					close() {
						disposeClosed.push(this.url);
					}
				},
				EventSource: class {
					constructor(url) {
						this.url = url;
						this.closed = new Promise((_, reject) => {
							rejectEs = reject;
						});
					}
					close() {
						disposeClosed.push(this.url);
					}
				},
			},
		});

		env.createWebSocket('wss://app.example/event-close');
		env.createWebSocket('wss://app.example/throw-add');
		env.createWebTransport('https://app.example/wt-resolve');
		env.createEventSource('/es-reject');
		assert.equal(env.stats().activeConnections, 4);

		// Firing 'close' event removes connection from activeConnections.
		for (const fn of listeners.get('wss://app.example/event-close')) fn();
		assert.equal(env.stats().activeConnections, 3);

		// Settling .closed (both resolve and reject) removes connections safely.
		resolveWt();
		rejectEs(new Error('transport failed'));
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(env.stats().activeConnections, 1);

		// Only the throw-add socket remains active and gets closed on dispose.
		env.dispose();
		assert.deepEqual(disposeClosed, ['wss://app.example/throw-add']);
		assert.equal(env.stats().activeConnections, 0);
	} finally {
		await cleanup();
	}
});
