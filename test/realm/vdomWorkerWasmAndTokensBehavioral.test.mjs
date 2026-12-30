import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VDOM_TOK_START_TAG,
					VDOM_TOK_END_TAG,
					VDOM_TOK_TEXT,
					decodeVdomHtmlTokens,
				} from './src/vdom/vdomCoreWasm.ts';
				export {
					computeSsrScriptKey,
					buildChunkedSource,
					computePreloadConcurrency,
				} from './src/vdom/vdomWorker.ts';
				export {
					getCachedVdomWasmModules,
					sendWasmModulesToWorker,
				} from './src/vdom/wasmModules.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('decodeVdomHtmlTokens handles corrupt headers, truncated streams, and valid tokens', async () => {
	const {
		VDOM_TOK_START_TAG,
		VDOM_TOK_END_TAG,
		VDOM_TOK_TEXT,
		decodeVdomHtmlTokens,
	} = await loadModules();

	assert.deepEqual(decodeVdomHtmlTokens(new Uint8Array(0)), []);
	assert.deepEqual(decodeVdomHtmlTokens(new Uint8Array([1, 2, 3])), []);

	// Huge count header on a 4-byte buffer must not throw RangeError.
	const hugeCount = new Uint8Array(4);
	new DataView(hugeCount.buffer).setUint32(0, 0xffffffff, true);
	assert.deepEqual(decodeVdomHtmlTokens(hugeCount), []);

	// Valid header with START_TAG claiming huge attrCount and truncated bytes.
	const truncStart = new Uint8Array([
		1,
		0,
		0,
		0,
		VDOM_TOK_START_TAG,
		1,
		0,
		0,
		0xff,
		0xff,
	]);
	const decodedTrunc = decodeVdomHtmlTokens(truncStart);
	assert.ok(Array.isArray(decodedTrunc));

	// Valid stream: <p>hi</p>
	const valid = new Uint8Array([
		3,
		0,
		0,
		0,
		VDOM_TOK_START_TAG,
		1,
		0,
		0x70, // 'p'
		0, // selfClosing = false
		0,
		0, // attrCount = 0
		VDOM_TOK_TEXT,
		2,
		0,
		0,
		0,
		0x68,
		0x69, // 'hi'
		VDOM_TOK_END_TAG,
		1,
		0,
		0x70, // 'p'
	]);
	const tokens = decodeVdomHtmlTokens(valid);
	assert.equal(tokens.length, 3);
	assert.equal(tokens[0].kind, VDOM_TOK_START_TAG);
	assert.equal(tokens[0].name, 'p');
	assert.equal(tokens[1].kind, VDOM_TOK_TEXT);
	assert.equal(tokens[1].text, 'hi');
	assert.equal(tokens[2].kind, VDOM_TOK_END_TAG);
	assert.equal(tokens[2].name, 'p');
});

test('vdomWorker helpers and wasmModules handle keys, chunked sources, concurrency bounds, and empty cache', async () => {
	const {
		computeSsrScriptKey,
		buildChunkedSource,
		computePreloadConcurrency,
		getCachedVdomWasmModules,
		sendWasmModulesToWorker,
	} = await loadModules();

	const k1 = computeSsrScriptKey('https://a.test/1.js', '');
	const k2 = computeSsrScriptKey('https://a.test/2.js', '');
	const k3 = computeSsrScriptKey('', 'console.log(1)');
	const k4 = computeSsrScriptKey('', 'console.log(2)');
	assert.equal(k1, 'url:https://a.test/1.js');
	assert.notEqual(k1, k2);
	assert.notEqual(k3, k4);

	const chunked = buildChunkedSource('const a = 1;'.repeat(500));
	assert.equal(chunked.len, 6000);
	assert.equal(chunked.isSingle, false);
	assert.ok(Array.isArray(chunked.chunks) && chunked.chunks.length >= 2);
	assert.equal(chunked.chunks.join('').length, 6000);

	const low = computePreloadConcurrency(0);
	const high = computePreloadConcurrency(10000);
	assert.ok(Number.isFinite(low) && low >= 1);
	assert.ok(Number.isFinite(high) && high >= low);

	const cached = getCachedVdomWasmModules();
	assert.equal(typeof cached, 'object');
	assert.doesNotThrow(() => {
		sendWasmModulesToWorker({ postMessage() {} });
	});
});
