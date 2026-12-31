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

test('Context worker RPC, callback lastError checks, invalidation throw, and sender origin fallback', async () => {
	const { Context, useNatives } = await loadContext();
	const consoleErrors = [];
	const fetched = [];
	let reply = { value: { ok: true } };

	class FakeChannel {
		constructor() {
			this.onmessage = null;
		}
		postMessage() {}
		close() {}
	}

	useNatives({
		global: { addEventListener() {} },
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
		console: { error: (...args) => consoleErrors.push(args.join(' ')) },
		fetch: async (url, init) => {
			fetched.push({ url, body: JSON.parse(init.body) });
			return { text: async () => JSON.stringify(reply) };
		},
	});

	const ext = { id: 'a'.repeat(32), manifest: {} };
	const ctx = new Context(
		ext,
		'content',
		'/stomp/c1/',
		'not-a-valid-url',
		't1',
	);
	ctx.place = { tab: { id: 5 }, frameId: 2 };

	// sender() handles invalid content URL -> origin 'null', copies tab, includes frameId.
	const sender = ctx.sender();
	assert.equal(sender.origin, 'null');
	assert.equal(sender.frameId, 2);
	assert.deepEqual(sender.tab, { id: 5 });

	// worker() RPC resolve and error.
	assert.deepEqual(await ctx.worker('storage', 'get', 'local'), { ok: true });
	assert.equal(fetched[0].url, '/stomp/c1/extapi');
	reply = { error: 'denied' };
	await assert.rejects(() => ctx.worker('storage', 'get', 'local'), /denied/);

	// method() callback mode: unchecked error logs, checked error does not.
	const failMethod = ctx.method(() => {
		throw new Error('boom');
	});
	await new Promise((resolve) => {
		failMethod(() => resolve());
	});
	assert.deepEqual(consoleErrors, ['Unchecked runtime.lastError: boom']);

	consoleErrors.length = 0;
	await new Promise((resolve) => {
		failMethod(() => {
			ctx.lastErrorChecked = true;
			resolve();
		});
	});
	assert.equal(consoleErrors.length, 0);

	// voidResult invokes callback with zero args.
	const voidMethod = ctx.method(() => 'ignored', { voidResult: true });
	const voidArgs = await new Promise((resolve) => {
		voidMethod((...args) => resolve(args));
	});
	assert.deepEqual(voidArgs, []);

	// Invalidated context throws synchronously.
	ctx.invalidated = true;
	assert.throws(() => voidMethod(), /Extension context invalidated/);
});
