import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadExtensionApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VIEW_MARK, extensionApi } from './src/extensions/runtime/api.ts';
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

test('extensionApi handles content vs MV3/MV2 page contexts, getURL, and lastError', async () => {
	const { extensionApi, useNatives } = await loadExtensionApi();
	useNatives({ Promise, JSON, defineProperty: Object.defineProperty });

	const extId = 'a'.repeat(32);
	const contentCtx = {
		ext: { id: extId, manifest: { manifest_version: 2 } },
		kind: 'content',
		lastError: { message: 'oops' },
		sync: (fn) => fn,
		method: (fn) => fn,
	};
	const contentApi = extensionApi(contentCtx);
	assert.equal(contentApi.inIncognitoContext, false);
	assert.equal(
		contentApi.getURL('/x/../y.html'),
		`chrome-extension://${extId}/y.html`,
	);
	assert.equal(contentApi.getBackgroundPage(), null);
	assert.deepEqual(contentApi.getViews(), []);
	assert.equal(await contentApi.isAllowedIncognitoAccess(), false);
	assert.equal(await contentApi.isAllowedFileSchemeAccess(), false);
	assert.equal(contentApi.setUpdateUrlData('ignored'), undefined);
	assert.equal(contentApi.lastError.message, 'oops');

	// MV3 extension page also returns null from getBackgroundPage.
	const mv3Ctx = {
		ext: { id: extId, manifest: { manifest_version: 3 } },
		kind: 'extension',
		lastError: undefined,
		sync: (fn) => fn,
		method: (fn) => fn,
	};
	const mv3Api = extensionApi(mv3Ctx);
	assert.equal(mv3Api.getBackgroundPage(), null);
	assert.equal(mv3Api.lastError, undefined);
});
