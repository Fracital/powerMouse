import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBuildChrome() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { buildChrome } from './src/extensions/runtime/api.ts';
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

function makeCtx(kind, manifest, permissions = []) {
	return {
		id: 'ctx-1',
		kind,
		invalidated: false,
		ext: {
			id: 'a'.repeat(32),
			name: 'EdgeExt',
			manifest,
			permissions,
			messages: [],
			uiLocale: 'en',
		},
		method: (fn) => fn,
		sync: (fn) => fn,
		event: (name) => ({ api: { name } }),
		on: () => {},
		worker: async () => undefined,
		hub: async () => undefined,
	};
}

test('buildChrome hides unread content namespaces after invalidation and preserves read ones', async () => {
	const { buildChrome, useNatives } = await loadBuildChrome();
	useNatives({
		Promise,
		JSON,
		defineProperty: Object.defineProperty,
		ownKeys: Reflect.ownKeys,
	});

	const ctx = makeCtx('content', { manifest_version: 3, name: 'C' });
	const chrome = buildChrome(ctx);

	// Read runtime before invalidation, leave storage unread.
	const rt = chrome.runtime;
	assert.ok(rt);
	ctx.invalidated = true;
	assert.equal(chrome.runtime, rt);
	assert.equal(chrome.storage, undefined);
});

test('buildChrome gates MV2/MV3 namespaces, aliases menus, and validates userScripts.execute', async () => {
	const { buildChrome, useNatives } = await loadBuildChrome();
	useNatives({
		Promise,
		JSON,
		defineProperty: Object.defineProperty,
		ownKeys: Reflect.ownKeys,
	});

	const mv2 = buildChrome(
		makeCtx('extension', { manifest_version: 2, name: 'V2', page_action: {} }, [
			'contextMenus',
			'userScripts',
		]),
	);
	assert.ok(mv2.browserAction);
	assert.ok(mv2.pageAction);
	assert.equal(mv2.action, undefined);
	assert.equal(mv2.menus, mv2.contextMenus);

	await assert.rejects(
		() => mv2.userScripts.execute({ target: { tabId: 1 }, js: [] }),
		/At least one js source/,
	);
	await assert.rejects(
		() =>
			mv2.userScripts.execute({
				target: { tabId: 1 },
				js: [{ code: '1' }, { file: 'a.js' }],
			}),
		/all code or all files/,
	);
});
