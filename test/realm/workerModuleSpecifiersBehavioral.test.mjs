import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				rewriteModuleWorkerSpecifiers,
				discoverModuleWorkerDependencies,
				discoverClassicWorkerImportScripts,
			} from './src/vdom/WorkerPlatformApis.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WorkerPlatformApis.ts module specifier helpers behavioral', () => {
	test('discoverModuleWorkerDependencies and rewriteModuleWorkerSpecifiers handle static/dynamic imports and ignore comments/strings', async () => {
		const { discoverModuleWorkerDependencies, rewriteModuleWorkerSpecifiers } =
			await loadWorkerPlatform();

		const base = 'https://app.example/workers/main.js';
		const source = `
			// import fake from './ignored-comment.js';
			const text = "import nope from './ignored-string.js'";
			import a from './a.js';
			import './side.js';
			export { x } from '../shared/x.js';
			const mod = import('./dyn.js');
			const other = import(dynamicVar);
		`;

		const deps = discoverModuleWorkerDependencies(source, base);
		assert.deepEqual(deps, [
			'https://app.example/workers/a.js',
			'https://app.example/shared/x.js',
			'https://app.example/workers/side.js',
			'https://app.example/workers/dyn.js',
		]);

		const rewritten = rewriteModuleWorkerSpecifiers(
			source,
			base,
			(spec) => (spec.startsWith('.') ? `blob:mapped/${spec}` : null),
			{ dynamicImportHelper: '__imp' },
		);
		assert.equal(rewritten.includes("'blob:mapped/./a.js'"), true);
		assert.equal(rewritten.includes("'blob:mapped/./side.js'"), true);
		assert.equal(rewritten.includes("'blob:mapped/../shared/x.js'"), true);
		assert.equal(rewritten.includes("'blob:mapped/./dyn.js'"), true);
		assert.equal(rewritten.includes('__imp(dynamicVar,'), true);
		assert.equal(rewritten.includes('./ignored-comment.js'), true);
		assert.equal(rewritten.includes('./ignored-string.js'), true);
	});

	test('discoverClassicWorkerImportScripts extracts resolved http(s) literal URLs and skips non-http schemes', async () => {
		const { discoverClassicWorkerImportScripts } = await loadWorkerPlatform();

		assert.deepEqual(
			discoverClassicWorkerImportScripts(
				'const x = 1;',
				'https://a.example/w.js',
			),
			[],
		);

		const urls = discoverClassicWorkerImportScripts(
			`
				importScripts('./one.js', "https://cdn.example/two.js");
				importScripts('data:text/javascript,1', './one.js');
			`,
			'https://a.example/dir/worker.js',
		);
		assert.deepEqual(urls, [
			'https://a.example/dir/one.js',
			'https://cdn.example/two.js',
		]);
	});
});
