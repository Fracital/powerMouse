import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { scriptingApi } from './src/extensions/runtime/api.ts';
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
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	console: globalThis.console,
});

function makeCtx(onPost) {
	const handlers = new Map();
	const workerCalls = [];
	const peers = new Map();
	const ctx = {
		id: 'bg-exec',
		peers,
		workerCalls,
		ext: { id: 'a'.repeat(32) },
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: () => ({ api: {}, dispatch() {} }),
		on(type, fn) {
			if (!handlers.has(type)) handlers.set(type, []);
			handlers.get(type).push(fn);
		},
		emit(type, msg) {
			for (const fn of handlers.get(type) ?? []) fn(msg);
		},
		post(packet) {
			onPost(packet, ctx);
			return true;
		},
		worker: async (area, name, ...args) => {
			workerCalls.push({ area, name, args });
			if (area === 'execute' && name === 'prepare') {
				return { route: '/stomp/extcs/k', key: 'exec-key' };
			}
			if (area === 'css' && name === 'prepare') {
				return 'body { color: red; }';
			}
			return undefined;
		},
	};
	return ctx;
}

test('scriptingApi executeScript validates tabId/access, ignores non-injectable worlds, and sorts exec-res by frameId', async () => {
	const posted = [];
	const ctx = makeCtx((packet, c) => {
		posted.push(packet);
		queueMicrotask(() => {
			// Unknown ctx is ignored
			c.emit('exec-res', {
				id: packet.id,
				ctx: 'stranger',
				frameId: 9,
				result: 'no',
			});
			// Frame 2 answers first
			c.emit('exec-res', {
				id: packet.id,
				ctx: 'c-frame2',
				frameId: 2,
				result: 'two',
			});
			// Frame 0 answers with error -> result omitted; non-integer frameId -> 0
			c.emit('exec-res', {
				id: packet.id,
				ctx: 'c-frame0',
				frameId: Number.NaN,
				error: 'boom',
			});
		});
	});
	const scripting = mod.scriptingApi(ctx);

	await assert.rejects(
		() => scripting.executeScript({ target: { tabId: 1.5 }, files: ['a.js'] }),
		/A target tab is required\./,
	);

	// Only a non-injectable world context exists (missing x: true)
	ctx.peers.set('world-only', {
		ctx: 'world-only',
		kind: 'content',
		tabId: 5,
		frameId: 0,
	});
	await assert.rejects(
		() => scripting.executeScript({ target: { tabId: 5 }, files: ['a.js'] }),
		/Cannot access contents of the page\./,
	);

	ctx.peers.set('c-frame0', {
		ctx: 'c-frame0',
		kind: 'content',
		x: true,
		tabId: 5,
		frameId: 0,
	});
	ctx.peers.set('c-frame2', {
		ctx: 'c-frame2',
		kind: 'content',
		x: true,
		tabId: 5,
		frameId: 2,
	});

	const results = await scripting.executeScript({
		target: { tabId: 5, allFrames: true },
		func: (x) => x + 1,
		args: [41],
		world: 'MAIN',
	});

	assert.equal(posted.length, 1);
	assert.equal(posted[0].world, 'MAIN');
	assert.equal(posted[0].frames, null);
	assert.equal(posted[0].route, '/stomp/extcs/k');
	assert.deepEqual(results, [
		{ frameId: 0, documentId: 'c-frame0' },
		{ frameId: 2, documentId: 'c-frame2', result: 'two' },
	]);
});

test('scriptingApi insertCSS prepares css and removeCSS skips prepare with remove=true', async () => {
	const posted = [];
	const ctx = makeCtx((packet, c) => {
		posted.push(packet);
		queueMicrotask(() => {
			c.emit('exec-res', { id: packet.id, ctx: 'c0', frameId: 0 });
		});
	});
	ctx.peers.set('c0', {
		ctx: 'c0',
		kind: 'content',
		x: true,
		tabId: 9,
		frameId: 0,
	});
	const scripting = mod.scriptingApi(ctx);

	assert.equal(
		await scripting.insertCSS({ target: { tabId: 9 }, css: 'body{margin:0}' }),
		undefined,
	);
	assert.equal(
		await scripting.removeCSS({ target: { tabId: 9 }, css: 'body{margin:0}' }),
		undefined,
	);

	assert.equal(ctx.workerCalls.length, 1);
	assert.equal(ctx.workerCalls[0].area, 'css');
	assert.equal(posted[0].css, 'body { color: red; }');
	assert.equal(posted[0].remove, false);
	assert.equal(posted[1].css, '');
	assert.equal(posted[1].remove, true);
	assert.equal(posted[0].cssKey, posted[1].cssKey);
});
