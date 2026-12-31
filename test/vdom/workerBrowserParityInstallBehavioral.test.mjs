import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installWorkerBrowserParityApis } from './src/vdom/WorkerBrowserParityApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('installWorkerBrowserParityApis installs core constructors and event handlers without throwing', async () => {
	const { installWorkerBrowserParityApis } = await loadModule();
	const target = {};
	const navigatorObj = {};
	const documentProto = {};
	const elementProto = {};

	installWorkerBrowserParityApis({
		target,
		currentUrl: () => 'https://example.test/page',
		documentProto,
		elementProto,
		navigatorObj,
	});

	assert.equal(typeof target.Navigator, 'function');
	assert.equal(typeof target.Location, 'function');
	assert.equal(typeof target.History, 'function');
	assert.equal(typeof target.Screen, 'function');
	assert.equal(typeof target.Performance, 'function');
	assert.equal(typeof target.XMLSerializer, 'function');
	assert.equal(typeof target.TextMetrics, 'function');
	assert.equal(typeof target.Scheduler, 'function');
	assert.equal(typeof target.URLPattern, 'function');

	// Second install must be idempotent without throwing.
	assert.doesNotThrow(() =>
		installWorkerBrowserParityApis({
			target,
			currentUrl: () => 'https://example.test/page',
			documentProto,
			elementProto,
			navigatorObj,
		}),
	);
});
