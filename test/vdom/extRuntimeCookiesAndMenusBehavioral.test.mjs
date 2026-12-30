import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApis() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { contextMenusApi, cookiesApi } from './src/extensions/runtime/api.ts';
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
	const workerCalls = [];
	const hubCalls = [];
	return {
		workerCalls,
		hubCalls,
		method: (fn) => fn,
		event: (name) => ({ api: { name } }),
		worker: async (ns, name, ...args) => {
			workerCalls.push([ns, name, ...args]);
			return { ok: true };
		},
		hub: async (name, ...args) => {
			hubCalls.push([name, ...args]);
			return undefined;
		},
	};
}

test('cookiesApi exposes enums, worker-backed cookie methods, and onChanged event', async () => {
	const { cookiesApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const cookies = cookiesApi(ctx);

	assert.equal(cookies.SameSiteStatus.NO_RESTRICTION, 'no_restriction');
	assert.equal(cookies.OnChangedCause.EXPIRED_OVERWRITE, 'expired_overwrite');
	assert.ok(cookies.onChanged);

	await cookies.get({ url: 'https://example.test', name: 'sid' });
	await cookies.getAllCookieStores();
	assert.deepEqual(ctx.workerCalls, [
		['cookies', 'get', { url: 'https://example.test', name: 'sid' }],
		['cookies', 'getAllCookieStores'],
	]);
});

test('contextMenusApi creates auto-ids, strips onclick, fires callback, and forwards updates/removals', async () => {
	const { contextMenusApi, useNatives } = await loadApis();
	useNatives({ Promise, JSON });
	const ctx = makeCtx();
	const menus = contextMenusApi(ctx);

	assert.equal(menus.ACTION_MENU_TOP_LEVEL_LIMIT, 6);
	assert.equal(menus.ContextType.SELECTION, 'selection');
	assert.ok(menus.onClicked);

	let cbFired = false;
	const id = await new Promise((resolve) => {
		const createdId = menus.create(
			{ title: 'Search', onclick: () => {} },
			() => {
				cbFired = true;
				resolve(createdId);
			},
		);
	});
	assert.equal(id, 'menu-1');
	assert.equal(cbFired, true);
	assert.deepEqual(ctx.hubCalls[0], [
		'menus.set',
		'menu-1',
		{ title: 'Search', id: 'menu-1' },
	]);

	await menus.update('menu-1', { title: 'Updated' });
	await menus.remove('menu-1');
	await menus.removeAll();
	assert.deepEqual(ctx.hubCalls.slice(1), [
		['menus.set', 'menu-1', { title: 'Updated' }],
		['menus.remove', 'menu-1'],
		['menus.remove', null],
	]);
});
