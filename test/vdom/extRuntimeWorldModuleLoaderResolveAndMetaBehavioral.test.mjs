import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ModuleLoader } from './src/extensions/runtime/world/modules.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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
	URL,
	TypeError,
	Promise,
	fetch: async () => {
		throw new Error('fetch should not run for cross-extension URL');
	},
});

test('ModuleLoader resolve and meta normalize relative paths and emulated origins to chrome-extension URLs', () => {
	const id = 'a'.repeat(32);
	const loader = new mod.ModuleLoader(
		id,
		1,
		'/stomp/ch/',
		() => [],
		() => null,
	);
	assert.equal(
		loader.resolve('./sub/util.js', `https://${id}.invalid/dir/main.js`),
		`chrome-extension://${id}/dir/sub/util.js`,
	);
	const meta = loader.meta(`chrome-extension://${id}/dir/main.js`);
	assert.equal(Object.getPrototypeOf(meta), null);
	assert.equal(meta.url, `chrome-extension://${id}/dir/main.js`);
	assert.equal(
		meta.resolve('../shared.js'),
		`chrome-extension://${id}/shared.js`,
	);
});

test('ModuleLoader import rejects cross-extension URLs without fetching', async () => {
	const id = 'a'.repeat(32);
	const otherId = 'b'.repeat(32);
	const loader = new mod.ModuleLoader(
		id,
		1,
		'/stomp/ch/',
		() => [],
		() => null,
	);
	await assert.rejects(
		() =>
			loader.import(
				`chrome-extension://${otherId}/evil.js`,
				`chrome-extension://${id}/main.js`,
			),
		TypeError,
	);
});
