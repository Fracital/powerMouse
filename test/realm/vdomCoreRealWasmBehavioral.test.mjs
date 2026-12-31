import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				initVdomCoreWasm,
				isVdomCoreWasmReady,
				getVdomCoreWasmModule,
				lz4CompressWasm,
				lz4DecompressWasm,
				tokenizeHtmlWasm,
				decodeVdomHtmlTokens,
				forEachVdomHtmlToken,
				VDOM_TOK_START_TAG,
				VDOM_TOK_END_TAG,
				VDOM_TOK_TEXT,
				VDOM_TOK_COMMENT,
				VDOM_TOK_DOCTYPE,
			} from './src/vdom/vdomCoreWasm.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	initVdomCoreWasm,
	isVdomCoreWasmReady,
	getVdomCoreWasmModule,
	lz4CompressWasm,
	lz4DecompressWasm,
	tokenizeHtmlWasm,
	decodeVdomHtmlTokens,
	forEachVdomHtmlToken,
	VDOM_TOK_START_TAG,
	VDOM_TOK_END_TAG,
	VDOM_TOK_TEXT,
	VDOM_TOK_COMMENT,
	VDOM_TOK_DOCTYPE,
} = mod;

function findWasmPath() {
	return ['dist/vdomCore.wasm', 'src/wasm/vdomCore.wasm'].find((p) =>
		fs.existsSync(p),
	);
}

describe('src/vdom/vdomCoreWasm.ts real vdomCore.wasm behavioral', () => {
	test('initVdomCoreWasm validates bytes and exposes ready state and module', () => {
		assert.equal(initVdomCoreWasm(new Uint8Array([0, 1, 2, 3])), false);

		const wasmPath = findWasmPath();
		assert.ok(wasmPath, 'expected real vdomCore.wasm binary to exist');
		assert.equal(initVdomCoreWasm(fs.readFileSync(wasmPath)), true);
		assert.equal(isVdomCoreWasmReady(), true);
		assert.equal(getVdomCoreWasmModule() instanceof WebAssembly.Module, true);
	});

	test('lz4CompressWasm and lz4DecompressWasm round-trip payloads cleanly', () => {
		const wasmPath = findWasmPath();
		assert.ok(wasmPath, 'expected real vdomCore.wasm binary to exist');
		assert.equal(initVdomCoreWasm(fs.readFileSync(wasmPath)), true);

		const payload = new TextEncoder().encode('stomp-vdom-'.repeat(40));
		const compressed = lz4CompressWasm(payload);
		assert.ok(compressed instanceof Uint8Array);
		assert.ok(compressed.byteLength > 0);
		assert.ok(compressed.byteLength < payload.byteLength);

		const restored = lz4DecompressWasm(compressed, payload.byteLength + 64);
		assert.ok(restored instanceof Uint8Array);
		assert.deepEqual(restored, payload);

		const bad = lz4DecompressWasm(new Uint8Array([0xff, 0xff, 0xff]), 16);
		assert.equal(bad, null);
	});

	test('tokenizeHtmlWasm decodes doctype, comment, start/end tags, attrs, and text', () => {
		const wasmPath = findWasmPath();
		assert.ok(wasmPath, 'expected real vdomCore.wasm binary to exist');
		assert.equal(initVdomCoreWasm(fs.readFileSync(wasmPath)), true);

		const html =
			'<!DOCTYPE html><!--hi--><div id="app" data-ok="1">hello</div>';
		const buf = tokenizeHtmlWasm(html);
		assert.ok(buf instanceof Uint8Array);
		assert.ok(buf.byteLength > 0);

		const tokens = decodeVdomHtmlTokens(buf);
		const types = tokens.map((t) => t.kind);
		assert.ok(types.includes(VDOM_TOK_DOCTYPE));
		assert.ok(types.includes(VDOM_TOK_COMMENT));
		assert.ok(types.includes(VDOM_TOK_START_TAG));
		assert.ok(types.includes(VDOM_TOK_TEXT));
		assert.ok(types.includes(VDOM_TOK_END_TAG));

		const start = tokens.find((t) => t.kind === VDOM_TOK_START_TAG);
		assert.equal(start.name, 'div');
		assert.deepEqual(start.attrs, [
			['id', 'app'],
			['data-ok', '1'],
		]);

		let cursorCount = 0;
		forEachVdomHtmlToken(buf, () => {
			cursorCount += 1;
		});
		assert.equal(cursorCount, tokens.length);
	});
});
