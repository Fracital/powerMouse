import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { Context, ApiError } from './src/extensions/runtime/context.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

function makeFakeBroadcastChannelClass() {
	const channels = new Map();
	class FakeBroadcastChannel {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			this.posted = [];
			if (!channels.has(name)) channels.set(name, new Set());
			channels.get(name).add(this);
		}
		postMessage(data) {
			this.posted.push(data);
			for (const ch of channels.get(this.name) ?? []) {
				if (ch !== this && typeof ch.onmessage === 'function') {
					ch.onmessage({ data });
				}
			}
		}
		close() {
			channels.get(this.name)?.delete(this);
		}
	}
	return { FakeBroadcastChannel, channels };
}

function installNatives({ fetchFn, FakeBroadcastChannel, consoleErrors }) {
	const listeners = new Map();
	const fakeGlobal = {
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
	};
	mod.useNatives({
		global: fakeGlobal,
		BroadcastChannel: FakeBroadcastChannel,
		fetch: fetchFn,
		JSON: globalThis.JSON,
		Reflect: globalThis.Reflect,
		Error: globalThis.Error,
		TypeError: globalThis.TypeError,
		Promise: globalThis.Promise,
		defineProperty: Object.defineProperty,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		setPrototypeOf: Object.setPrototypeOf,
		structuredClone: globalThis.structuredClone.bind(globalThis),
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		addEventListener(type, fn) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(fn);
		},
		randomUUID: () => '00000000-0000-4000-8000-000000000001',
		callback: (fn) => fn,
		console: {
			error: (...args) => consoleErrors.push(args.join(' ')),
			warn: () => {},
		},
	});
	return { listeners, fakeGlobal };
}

function makeExt() {
	return {
		id: 'abcdefabcdefabcdefabcdefabcdefab',
		name: 'ContextTestExt',
		uiLocale: 'en',
		base: 'chrome-extension://abcdefabcdefabcdefabcdefabcdefab/',
		permissions: ['storage'],
		manifest: {
			name: 'ContextTestExt',
			version: '1.0',
			manifest_version: 3,
		},
		messages: {},
	};
}

test('Context manages presence, peers, filtered bus events, contextGone, and pagehide bye', async () => {
	const { FakeBroadcastChannel } = makeFakeBroadcastChannelClass();
	const consoleErrors = [];
	const { listeners } = installNatives({
		fetchFn: async () => ({ text: async () => '{}' }),
		FakeBroadcastChannel,
		consoleErrors,
	});

	const ext = makeExt();
	const page = new mod.Context(
		ext,
		'page',
		'/stomp/k1/',
		'https://host.test/ext/page.html',
		undefined,
	);
	const content = new mod.Context(
		ext,
		'content',
		'/stomp/k1/',
		'https://example.com/article',
		'tok-1',
	);
	content.injects = true;
	content.place = {
		tabId: 7,
		frameId: 0,
		tab: { id: 7, url: 'https://example.com/article' },
	};

	const msgEvent = content.event('runtime.onMessage');
	msgEvent.api.addListener(() => {});
	const presence = content.presence();
	assert.equal(presence.m, true);
	assert.equal(presence.c, false);
	assert.equal(presence.x, true);
	assert.equal(presence.tabId, 7);

	// announce sends presence on next timer tick; page receives it
	content.announce();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(page.peers.get(content.id)?.tabId, 7);

	// filtered bus event dispatches only to matching URL filter on non-content contexts
	const received = [];
	page
		.event('webNavigation.onCompleted')
		.api.addListener((d) => received.push(['match', d.id]), {
			url: [{ hostEquals: 'example.com' }],
		});
	page
		.event('webNavigation.onCompleted')
		.api.addListener((d) => received.push(['miss', d.id]), {
			url: [{ hostEquals: 'other.test' }],
		});
	content
		.event('webNavigation.onCompleted')
		.api.addListener(() => received.push(['content']));
	content.post({
		t: 'event',
		name: 'webNavigation.onCompleted',
		url: 'https://example.com/page',
		args: [{ id: 1 }],
	});
	assert.deepEqual(received, [['match', 1]]);

	// sender formatting for content vs page
	const cSender = content.sender();
	assert.equal(cSender.origin, 'https://example.com');
	assert.equal(cSender.frameId, 0);
	assert.equal(cSender.tab.id, 7);
	const pSender = page.sender();
	assert.equal(pSender.origin, `chrome-extension://${ext.id}`);
	assert.equal('frameId' in pSender, false);

	// contextGone invalidates content context only
	page.post({ t: 'contextGone' });
	assert.equal(content.invalidated, true);
	assert.equal(page.invalidated, false);

	// pagehide posts bye and removes peer
	for (const fn of listeners.get('pagehide') ?? []) fn();
	assert.equal(page.peers.has(content.id), false);
	assert.deepEqual(consoleErrors, []);
});

test('Context hub, worker, method (promise/callback/lastError/invalidated), and sync', async () => {
	const { FakeBroadcastChannel } = makeFakeBroadcastChannelClass();
	const consoleErrors = [];
	const fetchCalls = [];
	installNatives({
		fetchFn: async (url, init) => {
			fetchCalls.push({ url, body: JSON.parse(init.body) });
			const req = JSON.parse(init.body);
			if (req.call === 'boom') {
				return { text: async () => JSON.stringify({ error: 'worker failed' }) };
			}
			return {
				text: async () => JSON.stringify({ value: { echoed: req.args } }),
			};
		},
		FakeBroadcastChannel,
		consoleErrors,
	});

	const ext = makeExt();
	const ctx = new mod.Context(
		ext,
		'page',
		'/stomp/k2/',
		'https://host.test/ext/popup.html',
		'tok-2',
	);

	// hub success & error round-trip over BroadcastChannel
	const peer = new FakeBroadcastChannel(ctx.bus.name);
	peer.onmessage = ({ data }) => {
		if (data.t !== 'hub') return;
		if (data.call === 'ok') {
			peer.postMessage({
				t: 'hubr',
				to: data.from,
				id: data.id,
				value: { n: data.args[0] + 1 },
			});
		} else {
			peer.postMessage({
				t: 'hubr',
				to: data.from,
				id: data.id,
				error: 'hub nope',
			});
		}
	};
	assert.deepEqual(await ctx.hub('ok', 41), { n: 42 });
	await assert.rejects(
		() => ctx.hub('fail'),
		(err) => {
			assert.ok(err instanceof mod.ApiError);
			assert.equal(err.message, 'hub nope');
			return true;
		},
	);

	// worker success & error
	assert.deepEqual(await ctx.worker('storage', 'get', 'k'), { echoed: ['k'] });
	assert.equal(fetchCalls[0].url, '/stomp/k2/extapi');
	assert.equal(fetchCalls[0].body.ext, ext.id);
	await assert.rejects(() => ctx.worker('storage', 'boom'), /worker failed/);

	// method: promise mode, voidResult, callback mode with checked & unchecked lastError
	const echo = ctx.method((x) => ({ x }));
	assert.deepEqual(await echo({ a: 1 }), { x: { a: 1 } });

	const voidFn = ctx.method(() => 'ignored', { voidResult: true });
	assert.equal(await voidFn(), undefined);

	const failing = ctx.method(() => {
		throw new Error('bad arg');
	});
	await assert.rejects(() => failing(), /bad arg/);

	await new Promise((resolve) => {
		failing(() => {
			assert.equal(ctx.lastError?.message, 'bad arg');
			ctx.lastErrorChecked = true;
			resolve();
		});
	});
	assert.equal(ctx.lastError, undefined);
	assert.equal(consoleErrors.length, 0);

	await new Promise((resolve) => {
		failing(() => {
			assert.equal(ctx.lastError?.message, 'bad arg');
			resolve();
		});
	});
	assert.equal(consoleErrors.length, 1);
	assert.match(consoleErrors[0], /Unchecked runtime\.lastError: bad arg/);

	// sync wraps thrown errors in natives.Error
	const syncBad = ctx.sync(() => {
		throw new Error('sync boom');
	});
	assert.throws(() => syncBad(), /sync boom/);

	// invalidated context throws synchronously before running method body
	ctx.invalidated = true;
	assert.throws(() => echo(1), /Extension context invalidated\./);
});
