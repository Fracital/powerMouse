import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadJsToWasm() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				formatWasmStackTrace,
				hashWasmModuleUrl,
				clearCompiledWasmModuleCache,
				getWasmClosureHandle,
			} from './src/vdom/JsToWasm.ts';`,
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

describe('src/vdom/JsToWasm.ts helpers behavioral', () => {
	test('formatWasmStackTrace formats V8-style traces in reverse frame order with anonymous fallback', async () => {
		const { formatWasmStackTrace } = await loadJsToWasm();

		assert.equal(formatWasmStackTrace('Error', 'boom', []), 'Error: boom');
		assert.equal(formatWasmStackTrace('TypeError', '', []), 'TypeError');

		const trace = formatWasmStackTrace(
			'RangeError',
			'bad',
			[
				{ fnTableIdx: 0, locIdx: 0 },
				{ fnTableIdx: 1, locIdx: 1 },
			],
			{
				scriptUrl: 'https://app.example/app.js',
				functions: [
					{ name: 'outer', line: 1, col: 1 },
					{ name: '<anonymous>', line: 5, col: 2 },
				],
				locations: [
					{ line: 2, col: 4 },
					{ line: 8, col: 9 },
				],
			},
		);
		assert.equal(
			trace,
			[
				'RangeError: bad',
				'    at https://app.example/app.js:8:9',
				'    at outer (https://app.example/app.js:2:4)',
			].join('\n'),
		);
	});

	test('hashWasmModuleUrl, clearCompiledWasmModuleCache, and getWasmClosureHandle work cleanly', async () => {
		const {
			hashWasmModuleUrl,
			clearCompiledWasmModuleCache,
			getWasmClosureHandle,
		} = await loadJsToWasm();

		const h1 = hashWasmModuleUrl('https://a.example/1.js');
		const h2 = hashWasmModuleUrl('https://a.example/1.js');
		const h3 = hashWasmModuleUrl('https://a.example/2.js');
		assert.equal(typeof h1, 'bigint');
		assert.equal(h1, h2);
		assert.notEqual(h1, h3);

		clearCompiledWasmModuleCache();

		const memory = new WebAssembly.Memory({ initial: 1 });
		const dv = new DataView(memory.buffer);
		dv.setUint32(16 + 4, 0, true);
		const invoked = [];
		const handle = getWasmClosureHandle(
			{
				memory,
				exports: {
					__vdom_invoke(ptr, arg0) {
						invoked.push([ptr, arg0]);
						return arg0 + 1;
					},
				},
				debugInfo: {
					scriptUrl: 'https://app.example/m.js',
					functions: [
						{
							name: 'inc',
							line: 1,
							col: 1,
							source: 'function inc(x) { return x + 1; }',
						},
					],
					locations: [],
				},
			},
			16,
		);

		assert.equal(handle.name, 'inc');
		assert.equal(handle.closurePtr, 16);
		assert.equal(handle.fnTableIdx, 0);
		assert.equal(handle.toString(), 'function inc(x) { return x + 1; }');
		assert.equal(handle(41), 42);
		assert.deepEqual(invoked, [[16, 41]]);
	});
});
