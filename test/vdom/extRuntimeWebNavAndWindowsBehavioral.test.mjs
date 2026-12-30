import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApis() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { webNavigationApi, windowsApi } from './src/extensions/runtime/api.ts';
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

function makeCtx() {
	const hubCalls = [];
	const events = new Map();
	return {
		hubCalls,
		events,
		method: (fn) => fn,
		event: (name) => {
			const api = { name };
			events.set(name, api);
			return { api };
		},
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			if (name === 'windows.get') return { id: 1, populated: args[0] };
			return { ok: true, name };
		},
	};
}

test('webNavigationApi exposes enums, hub-backed frame queries, and navigation events', async () => {
	const { webNavigationApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const wn = webNavigationApi(ctx);

	assert.equal(wn.TransitionType.LINK, 'link');
	assert.equal(wn.TransitionQualifier.SERVER_REDIRECT, 'server_redirect');
	assert.ok(wn.onCommitted);
	assert.ok(wn.onCompleted);
	assert.ok(wn.onHistoryStateUpdated);

	await wn.getFrame({ tabId: 3, frameId: 0, documentId: 'd1' });
	await wn.getAllFrames({ tabId: 3 });
	assert.deepEqual(ctx.hubCalls, [
		['webNavigation.getFrame', 3, 0, 'd1'],
		['webNavigation.getAllFrames', 3],
	]);
});

test('windowsApi exposes constants, queries, create with single/array urls, and remove', async () => {
	const { windowsApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const win = windowsApi(ctx);

	assert.equal(win.WINDOW_ID_NONE, -1);
	assert.equal(win.WINDOW_ID_CURRENT, -2);
	assert.deepEqual(await win.get(1, { populate: true }), {
		id: 1,
		populated: true,
	});
	assert.deepEqual(await win.getAll(), [{ id: 1, populated: false }]);
	assert.equal(await win.remove(1), undefined);

	ctx.hubCalls.length = 0;
	const created = await win.create({
		url: ['https://a.test/', 'https://b.test/'],
	});
	assert.deepEqual(created, { id: 1, populated: true });
	assert.deepEqual(ctx.hubCalls, [
		['tabs.create', { url: 'https://a.test/' }],
		['tabs.create', { url: 'https://b.test/' }],
		['windows.get', true],
	]);
});
