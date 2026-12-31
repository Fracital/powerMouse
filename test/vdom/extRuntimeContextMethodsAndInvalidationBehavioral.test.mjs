import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadContext() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { Context } from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('Context manages peers, invalidation, filtered hub events, hub RPC round-trips, and handler isolation', async () => {
	const { Context, useNatives } = await loadContext();
	const posted = [];
	const channels = [];
	const pageListeners = new Map();

	class FakeChannel {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			channels.push(this);
		}
		postMessage(msg) {
			posted.push(msg);
		}
		close() {}
	}

	useNatives({
		global: {
			addEventListener: (type, fn) => pageListeners.set(type, fn),
		},
		addEventListener(type, fn) {
			return this.addEventListener(type, fn);
		},
		callback: (fn) => fn,
		BroadcastChannel: FakeChannel,
		Promise,
		JSON,
		Error,
		TypeError,
		Reflect,
		setTimeout,
		clearTimeout,
		console: { error: () => {} },
	});

	const ext = { id: 'a'.repeat(32), manifest: {} };
	const bg = new Context(
		ext,
		'background',
		'/stomp/c1/',
		`https://${ext.id}.invalid/sw.js`,
		undefined,
	);
	const bus = channels[0];

	// presence ignores self, stores others, bye deletes.
	bus.onmessage({
		data: { t: 'presence', p: { ctx: bg.id, kind: 'background' } },
	});
	assert.equal(bg.peers.size, 0);
	bus.onmessage({ data: { t: 'presence', p: { ctx: 'tab-1', kind: 'tab' } } });
	assert.equal(bg.peers.has('tab-1'), true);
	bus.onmessage({ data: { t: 'bye', ctx: 'tab-1' } });
	assert.equal(bg.peers.has('tab-1'), false);

	// contextGone does not invalidate background contexts.
	bus.onmessage({ data: { t: 'contextGone' } });
	assert.equal(bg.invalidated, false);

	// Filtered hub event dispatches only to matching URL listeners.
	const fired = [];
	const ev = bg.event('webNavigation.onCompleted');
	ev.api.addListener((d) => fired.push(['match', d]), {
		url: [{ hostEquals: 'ok.test' }],
	});
	ev.api.addListener((d) => fired.push(['miss', d]), {
		url: [{ hostEquals: 'nope.test' }],
	});
	bus.onmessage({
		data: {
			t: 'event',
			name: 'webNavigation.onCompleted',
			url: 'https://ok.test/page',
			args: [{ tabId: 1 }],
		},
	});
	assert.deepEqual(fired, [['match', { tabId: 1 }]]);

	// hub() resolve and reject round-trips via hubr.
	const pOk = bg.hub('tabs.get', 1);
	const call1 = posted[posted.length - 1];
	bus.onmessage({
		data: { t: 'hubr', to: 'wrong', id: call1.id, value: 'bad' },
	});
	bus.onmessage({
		data: { t: 'hubr', to: bg.id, id: call1.id, value: { id: 1 } },
	});
	assert.deepEqual(await pOk, { id: 1 });

	const pErr = bg.hub('tabs.get', 99);
	const call2 = posted[posted.length - 1];
	bus.onmessage({
		data: { t: 'hubr', to: bg.id, id: call2.id, error: 'missing' },
	});
	await assert.rejects(pErr, /missing/);

	// Throwing handler is isolated from subsequent handlers.
	const seen = [];
	bg.on('custom', () => {
		throw new Error('handler boom');
	});
	bg.on('custom', () => seen.push('ran'));
	bus.onmessage({ data: { t: 'custom' } });
	assert.deepEqual(seen, ['ran']);

	// pagehide posts bye.
	pageListeners.get('pagehide')();
	assert.deepEqual(posted[posted.length - 1], { t: 'bye', ctx: bg.id });

	// content context invalidates on contextGone and ignores hub events.
	const cs = new Context(
		ext,
		'content',
		'/stomp/c1/',
		'https://site.test/',
		'tok',
	);
	const csBus = channels[1];
	const csFired = [];
	cs.event('action.onClicked').api.addListener(() => csFired.push(1));
	csBus.onmessage({ data: { t: 'event', name: 'action.onClicked', args: [] } });
	assert.equal(csFired.length, 0);
	csBus.onmessage({ data: { t: 'contextGone' } });
	assert.equal(cs.invalidated, true);
});
