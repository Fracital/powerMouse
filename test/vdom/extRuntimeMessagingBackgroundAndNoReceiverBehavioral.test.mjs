import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					backgroundOf,
					sendMessage,
				} from './src/extensions/runtime/messaging.ts';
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
mod.useNatives({
	JSON,
	Promise,
	Error,
	TypeError,
	setTimeout,
	clearTimeout,
	setInterval,
	clearInterval,
	Reflect,
});

test('backgroundOf returns an already-present background peer without polling or waking', async () => {
	const bg = {
		ctx: 'bg-1',
		kind: 'background',
		url: 'chrome-extension://a/sw.js',
	};
	let woke = false;
	const ctx = {
		peers: new Map([
			['tab-1', { ctx: 'tab-1', kind: 'content' }],
			['bg-1', bg],
		]),
		post: () => {
			throw new Error('should not roll');
		},
		hub: async () => {
			woke = true;
			return true;
		},
	};
	assert.equal(await mod.backgroundOf(ctx), bg);
	assert.equal(woke, false);
});

test('sendMessage rejects with receiving-end error when no target peer matches', async () => {
	const ctx = {
		id: 'c1',
		placed: Promise.resolve(),
		peers: new Map([['other', { ctx: 'other', kind: 'popup', tabId: 9 }]]),
		post: () => {},
		hub: async () => false,
		on: () => () => {},
	};
	await assert.rejects(
		() => mod.sendMessage(ctx, { kind: 'tab', tabId: 42 }, { ping: 1 }),
		/Receiving end does not exist|Could not establish connection/,
	);
});
