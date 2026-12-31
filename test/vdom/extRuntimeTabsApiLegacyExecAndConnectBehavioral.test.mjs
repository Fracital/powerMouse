import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { tabsApi } from './src/extensions/runtime/api.ts';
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

test('tabsApi legacy executeScript, insertCSS, and removeCSS handle overloaded tabId, frameId, and allFrames', async () => {
	const { tabsApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect, setTimeout, clearTimeout });

	const onMap = new Map();
	const posted = [];
	const ctx = {
		id: 'ext-legacy',
		url: 'https://a.invalid/index.html',
		place: { tab: { id: 1 } },
		peers: new Map([
			['cs-1', { ctx: 'cs-1', kind: 'content', x: true, tabId: 7, frameId: 0 }],
			['cs-2', { ctx: 'cs-2', kind: 'content', x: true, tabId: 7, frameId: 2 }],
		]),
		on(type, fn) {
			onMap.set(type, fn);
		},
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		worker: async (area, _call) =>
			area === 'execute' ? { route: '/r', key: 'k' } : 'body{}',
		hub: async (name) => (name === 'tabs.active' ? { id: 7 } : undefined),
		post(msg) {
			posted.push(msg);
			const onRes = onMap.get('exec-res');
			queueMicrotask(() => {
				if (msg.frames === null || msg.frames.includes(0))
					onRes({ id: msg.id, ctx: 'cs-1', frameId: 0, result: 'r0' });
				if (msg.frames === null || msg.frames.includes(2))
					onRes({ id: msg.id, ctx: 'cs-2', frameId: 2, result: 'r2' });
			});
			return true;
		},
	};

	const tabs = tabsApi(ctx);

	// Omitted tabId uses active tab (7) and returns unboxed result values.
	assert.deepEqual(await tabs.executeScript({ code: '1+1' }), ['r0']);
	assert.equal(posted[0].tabId, 7);
	assert.deepEqual(posted[0].frames, [0]);

	// Explicit tabId + allFrames sends frames: null and returns both frames sorted by frameId.
	assert.deepEqual(
		await tabs.executeScript(7, { file: 'a.js', allFrames: true }),
		['r0', 'r2'],
	);
	assert.equal(posted[1].frames, null);

	// insertCSS with explicit frameId targets only that frame.
	assert.equal(await tabs.insertCSS(7, { code: 'a{}', frameId: 2 }), undefined);
	assert.deepEqual(posted[2].frames, [2]);
	assert.equal(posted[2].remove, false);

	// removeCSS on active tab sets remove: true.
	assert.equal(await tabs.removeCSS({ file: 'a.css' }), undefined);
	assert.equal(posted[3].tabId, 7);
	assert.equal(posted[3].remove, true);
});
