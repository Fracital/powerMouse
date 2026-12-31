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
const consoleErrors = [];

class FakeBC {
	constructor(name) {
		this.name = name;
		this.onmessage = null;
	}
	postMessage() {}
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
	console: {
		error: (...args) => consoleErrors.push(args.join(' ')),
	},
});

function makeCtx(
	kind = 'popup',
	url = `https://${'a'.repeat(32)}.invalid/p.html`,
) {
	return new mod.Context(
		{
			id: 'a'.repeat(32),
			manifest: { name: 'Demo', version: '1.0', manifest_version: 3 },
		},
		kind,
		'/stomp/ch/',
		url,
		kind === 'content' ? 'tok' : undefined,
	);
}

test('Context sender maps extension URLs to chrome-extension origin and isolates tab copy', () => {
	const ctx = makeCtx('popup');
	ctx.place = { tabId: 3, frameId: 0, tab: { id: 3, title: 'T' } };
	const sender = ctx.sender();
	assert.equal(sender.origin, `chrome-extension://${'a'.repeat(32)}`);
	assert.equal(sender.url, `chrome-extension://${'a'.repeat(32)}/p.html`);
	assert.equal(sender.frameId, 0);
	sender.tab.title = 'mutated';
	assert.equal(ctx.place.tab.title, 'T');

	const content = makeCtx('content', 'not-a-valid-url');
	assert.equal(content.sender().origin, 'null');
});

test('Context method handles voidResult, unchecked lastError logging, invalidated throw, and sync error wrapping', async () => {
	consoleErrors.length = 0;
	const ctx = makeCtx('content', 'https://example.com/');
	const voidFn = ctx.method(async () => ({ secret: 1 }), { voidResult: true });
	assert.equal(await voidFn(), undefined);

	const failing = ctx.method(async () => {
		throw new Error('denied');
	});
	await new Promise((resolve) => {
		failing(() => {
			assert.equal(ctx.lastError?.message, 'denied');
			resolve();
		});
	});
	assert.equal(ctx.lastError, undefined);
	assert.ok(
		consoleErrors.some((line) =>
			line.includes('Unchecked runtime.lastError: denied'),
		),
	);

	const syncFn = ctx.sync(() => {
		throw 'raw-string-error';
	});
	assert.throws(() => syncFn(), /raw-string-error/);

	ctx.invalidated = true;
	assert.throws(() => voidFn(), /Extension context invalidated/);
});
