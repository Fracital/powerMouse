import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { scriptingApi } from './src/extensions/runtime/api.ts';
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

test('scriptingApi validates executeScript targets, serializes func/args, and forwards CSS and script registration', async () => {
	const { scriptingApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect, setTimeout, clearTimeout });

	const workerCalls = [];
	const onMap = new Map();
	const posted = [];
	const ctx = {
		id: 'ext-ctx',
		ext: { id: 'a'.repeat(32), manifest: {} },
		peers: new Map([
			['cs-1', { ctx: 'cs-1', kind: 'content', x: true, tabId: 1, frameId: 0 }],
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
		worker: async (...args) => {
			workerCalls.push(args);
			if (args[1] === 'prepare') return { route: '/r', key: 'k' };
			return args[0] === 'css' ? 'body{margin:0}' : [{ id: 's1' }];
		},
		hub: async () => ({ injected: true }),
		post(msg) {
			posted.push(msg);
			const onRes = onMap.get('exec-res');
			queueMicrotask(() =>
				onRes({ id: msg.id, ctx: 'cs-1', frameId: 0, result: 'ok-res' }),
			);
			return true;
		},
		event: () => ({ api: {} }),
	};

	const api = scriptingApi(ctx);
	assert.deepEqual(api.ExecutionWorld, { ISOLATED: 'ISOLATED', MAIN: 'MAIN' });
	assert.deepEqual(api.StyleOrigin, { AUTHOR: 'AUTHOR', USER: 'USER' });

	await assert.rejects(
		() => api.executeScript({ target: { tabId: 1 } }),
		/Exactly one of func and files must be specified/,
	);

	const execRes = await api.executeScript({
		target: { tabId: 1 },
		func: (x) => x + 1,
		args: [4],
		world: 'MAIN',
	});
	assert.deepEqual(execRes, [
		{ frameId: 0, documentId: 'cs-1', result: 'ok-res' },
	]);
	assert.equal(posted[0].world, 'MAIN');

	assert.equal(
		await api.insertCSS({ target: { tabId: 1 }, css: 'body{margin:0}' }),
		undefined,
	);
	assert.equal(
		await api.removeCSS({ target: { tabId: 1 }, files: ['a.css'] }),
		undefined,
	);
	assert.equal(posted[2].remove, true);

	assert.equal(
		await api.registerContentScripts([{ id: 's1', matches: ['<all_urls>'] }]),
		undefined,
	);
	assert.deepEqual(await api.getRegisteredContentScripts(), [{ id: 's1' }]);
	assert.equal(await api.unregisterContentScripts({ ids: ['s1'] }), undefined);
	assert.equal(
		await api.updateContentScripts([{ id: 's1', matches: ['https://*/*'] }]),
		undefined,
	);

	assert.deepEqual(workerCalls.slice(-4), [
		[
			'scripting',
			'registerContentScripts',
			[{ id: 's1', matches: ['<all_urls>'] }],
		],
		['scripting', 'getRegisteredContentScripts', null],
		['scripting', 'unregisterContentScripts', { ids: ['s1'] }],
		[
			'scripting',
			'updateContentScripts',
			[{ id: 's1', matches: ['https://*/*'] }],
		],
	]);
});
