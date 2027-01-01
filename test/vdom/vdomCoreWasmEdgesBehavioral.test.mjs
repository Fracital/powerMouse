import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdomCoreWasm() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/vdomCoreWasm.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('vdomCoreWasm LZ4 round-trips empty, repetitive, and pseudo-random payloads', async () => {
	const {
		lz4CompressWasm,
		lz4DecompressWasm,
		isVdomCoreWasmReady,
		getVdomCoreWasmModule,
	} = await loadVdomCoreWasm();

	const empty = new Uint8Array(0);
	const emptyComp = lz4CompressWasm(empty);
	assert.ok(emptyComp);
	assert.equal(isVdomCoreWasmReady(), true);
	assert.ok(getVdomCoreWasmModule() instanceof WebAssembly.Module);
	assert.deepEqual([...lz4DecompressWasm(emptyComp, 0)], []);

	const repetitive = new TextEncoder().encode(
		'<div class="card">hello world</div>'.repeat(64),
	);
	const repComp = lz4CompressWasm(repetitive);
	assert.ok(repComp);
	assert.ok(repComp.byteLength < repetitive.byteLength);
	assert.deepEqual(
		[...lz4DecompressWasm(repComp, repetitive.byteLength)],
		[...repetitive],
	);

	// Pseudo-random incompressible payload.
	const noisy = new Uint8Array(1024);
	let seed = 0x12345678;
	for (let i = 0; i < noisy.length; i++) {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		noisy[i] = seed >>> 24;
	}
	const noisyComp = lz4CompressWasm(noisy);
	assert.ok(noisyComp);
	assert.deepEqual(
		[...lz4DecompressWasm(noisyComp, noisy.byteLength)],
		[...noisy],
	);
});

test('vdomCoreWasm tokenizeHtmlWasm matches decodeVdomHtmlTokens and forEachVdomHtmlToken', async () => {
	const {
		tokenizeHtmlWasm,
		decodeVdomHtmlTokens,
		forEachVdomHtmlToken,
		VDOM_TOK_DOCTYPE,
		VDOM_TOK_START_TAG,
		VDOM_TOK_END_TAG,
		VDOM_TOK_TEXT,
		VDOM_TOK_COMMENT,
	} = await loadVdomCoreWasm();

	const html =
		'<!doctype html><!--note--><div id="a" data-x="1">hello<br></div>';
	const buf = tokenizeHtmlWasm(html);
	assert.ok(buf instanceof Uint8Array);

	const decoded = decodeVdomHtmlTokens(buf);
	const types = decoded.map((t) => t.kind);
	assert.deepEqual(types, [
		VDOM_TOK_DOCTYPE,
		VDOM_TOK_COMMENT,
		VDOM_TOK_START_TAG,
		VDOM_TOK_TEXT,
		VDOM_TOK_START_TAG,
		VDOM_TOK_END_TAG,
	]);

	const divTok = decoded[2];
	assert.equal(divTok.name, 'div');
	assert.equal(divTok.attrs.length, 2);
	assert.deepEqual(divTok.attrs, [
		['id', 'a'],
		['data-x', '1'],
	]);
	assert.equal(decoded[3].text, 'hello');

	const streamedKinds = [];
	forEachVdomHtmlToken(buf, (cursor) => {
		streamedKinds.push(cursor.kind);
	});
	assert.deepEqual(streamedKinds, types);
});
