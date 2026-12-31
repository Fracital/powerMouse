import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

class FakeBC {
	constructor(name) {
		this.name = name;
		this.onmessage = null;
		this.posted = [];
	}
	postMessage(msg) {
		this.posted.push(msg);
	}
	close() {}
}

mod.useNatives({
	global: {},
	addEventListener: () => {},
	callback: (fn) => fn,
	Promise,
	Error,
	TypeError,
	JSON,
	setTimeout,
	clearTimeout,
	BroadcastChannel: FakeBC,
	Reflect,
});

function makeExt() {
	return {
		id: 'a'.repeat(32),
		manifest: { name: 'Demo', version: '1.0', manifest_version: 3 },
	};
}

test('Context tracks remote peers, ignores self presence, and handles contextGone only for content', () => {
	const content = new mod.Context(
		makeExt(),
		'content',
		'/stomp/ch/',
		'https://example.com/',
		'tok',
	);
	content.bus.onmessage({
		data: { t: 'presence', p: { ctx: content.id, kind: 'content' } },
	});
	assert.equal(content.peers.size, 0);

	content.bus.onmessage({
		data: { t: 'presence', p: { ctx: 'peer-1', kind: 'background' } },
	});
	assert.equal(content.peers.size, 1);

	content.bus.onmessage({ data: { t: 'bye', ctx: 'peer-1' } });
	assert.equal(content.peers.size, 0);

	content.bus.onmessage({ data: { t: 'contextGone' } });
	assert.equal(content.invalidated, true);

	const popup = new mod.Context(
		makeExt(),
		'popup',
		'/stomp/ch/',
		`https://${'a'.repeat(32)}.invalid/popup.html`,
		undefined,
	);
	popup.bus.onmessage({ data: { t: 'contextGone' } });
	assert.equal(popup.invalidated, false);
});

test('Context dispatches bus event only to non-content contexts', () => {
	const fired = [];
	const popup = new mod.Context(
		makeExt(),
		'popup',
		'/stomp/ch/',
		`https://${'a'.repeat(32)}.invalid/popup.html`,
		undefined,
	);
	popup.event('action.onClicked').api.addListener((arg) => fired.push(arg));
	popup.bus.onmessage({
		data: { t: 'event', name: 'action.onClicked', args: [{ id: 7 }] },
	});
	assert.deepEqual(fired, [{ id: 7 }]);

	const contentFired = [];
	const content = new mod.Context(
		makeExt(),
		'content',
		'/stomp/ch/',
		'https://example.com/',
		'tok',
	);
	content
		.event('action.onClicked')
		.api.addListener((arg) => contentFired.push(arg));
	content.bus.onmessage({
		data: { t: 'event', name: 'action.onClicked', args: [{ id: 7 }] },
	});
	assert.deepEqual(contentFired, []);
});
