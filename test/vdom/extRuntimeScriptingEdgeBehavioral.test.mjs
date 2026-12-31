import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScriptingApi() {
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

test('scriptingApi validates executeScript args and delegates content script registration ops', async () => {
	const { scriptingApi, useNatives } = await loadScriptingApi();
	useNatives({ Promise, JSON });
	const workerCalls = [];
	const ctx = {
		ext: { id: 'a'.repeat(32) },
		method: (fn) => fn,
		worker: async (ns, op, ...args) => {
			workerCalls.push([ns, op, ...args]);
			return [];
		},
	};
	const scripting = scriptingApi(ctx);

	assert.equal(scripting.ExecutionWorld.MAIN, 'MAIN');
	assert.equal(scripting.StyleOrigin.USER, 'USER');

	await assert.rejects(
		() => scripting.executeScript({ target: { tabId: 1 } }),
		/Exactly one of func and files/,
	);

	await scripting.registerContentScripts([{ id: 's1', js: ['a.js'] }]);
	await scripting.getRegisteredContentScripts();
	await scripting.updateContentScripts([{ id: 's1', js: ['b.js'] }]);
	await scripting.unregisterContentScripts({ ids: ['s1'] });

	assert.deepEqual(workerCalls, [
		['scripting', 'registerContentScripts', [{ id: 's1', js: ['a.js'] }]],
		['scripting', 'getRegisteredContentScripts', null],
		['scripting', 'updateContentScripts', [{ id: 's1', js: ['b.js'] }]],
		['scripting', 'unregisterContentScripts', { ids: ['s1'] }],
	]);
});
