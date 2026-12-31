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

test('tabsApi handles zoom, language, captureVisibleTab error, discard, duplicate, highlight, and move', async () => {
	const { tabsApi, useNatives } = await loadApi();
	useNatives({ Promise, JSON, Error, Reflect });

	const hubCalls = [];
	const ctx = {
		url: 'https://a.invalid/index.html',
		place: { tab: { id: 1 } },
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name } }),
		hub: async (...args) => {
			hubCalls.push(args);
			if (args[0] === 'tabs.get')
				return { id: args[1], url: `https://example.test/${args[1]}` };
			if (args[0] === 'tabs.create') return { id: 99, url: args[1].url };
			if (args[0] === 'windows.get') return { id: 10 };
			return undefined;
		},
	};

	const tabs = tabsApi(ctx);
	assert.equal(await tabs.setZoom(1, 1.5), undefined);
	assert.equal(await tabs.getZoom(1), 1);
	assert.deepEqual(await tabs.getZoomSettings(1), {
		mode: 'automatic',
		scope: 'per-origin',
		defaultZoomFactor: 1,
	});
	assert.equal(await tabs.detectLanguage(1), 'und');
	await assert.rejects(
		() => tabs.captureVisibleTab(),
		/captureVisibleTab is not supported/,
	);

	assert.equal(await tabs.discard(), undefined);
	assert.deepEqual(await tabs.discard(4), {
		id: 4,
		url: 'https://example.test/4',
	});

	assert.deepEqual(await tabs.duplicate(2), {
		id: 99,
		url: 'https://example.test/2',
	});

	assert.deepEqual(await tabs.highlight({ tabs: [5, 6] }), { id: 10 });
	assert.deepEqual(hubCalls.slice(-2), [
		['tabs.update', 5, { active: true }],
		['windows.get'],
	]);

	assert.deepEqual(await tabs.move(3), {
		id: 3,
		url: 'https://example.test/3',
	});
	assert.deepEqual(await tabs.move([3, 4]), [
		{ id: 3, url: 'https://example.test/3' },
		{ id: 4, url: 'https://example.test/4' },
	]);
});
