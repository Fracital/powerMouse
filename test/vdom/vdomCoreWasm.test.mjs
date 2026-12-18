import assert from 'node:assert/strict';
import test from 'node:test';
import {
	decodeVdomHtmlTokens,
	isVdomCoreWasmReady,
	lz4CompressWasm,
	lz4DecompressWasm,
	tokenizeHtmlWasm,
	VDOM_TOK_COMMENT,
	VDOM_TOK_DOCTYPE,
	VDOM_TOK_END_TAG,
	VDOM_TOK_START_TAG,
	VDOM_TOK_TEXT,
} from '../../dist/vdom.mjs';

test('vdomCore.wasm: LZ4 compress/decompress roundtrip and overflow guard', () => {
	const input = new TextEncoder().encode(
		'{"op":"SET_ATTR","nodeId":42,"name":"href","value":"https://example.com/a/b/c"}'.repeat(
			64,
		),
	);
	const compressed = lz4CompressWasm(input);
	assert.ok(compressed instanceof Uint8Array);
	assert.equal(isVdomCoreWasmReady(), true);
	assert.ok(compressed.byteLength < input.byteLength);
	const inflated = lz4DecompressWasm(compressed, input.byteLength + 16);
	assert.ok(inflated);
	assert.deepEqual(inflated, input);
	assert.equal(lz4DecompressWasm(compressed, 32), null);
});

test('vdomCore.wasm: HTML5 tokenizer handles doctype, comments, attrs, and rawtext script', () => {
	const buf = tokenizeHtmlWasm(
		'<!DOCTYPE html><!--c--><DIV id="root" disabled><script>if(a<b){x="</div>";}</script></DIV>',
	);
	assert.ok(buf instanceof Uint8Array);
	const toks = decodeVdomHtmlTokens(buf);
	assert.equal(toks[0].kind, VDOM_TOK_DOCTYPE);
	assert.equal(toks[0].name, 'html');
	assert.equal(toks[1].kind, VDOM_TOK_COMMENT);
	assert.equal(toks[2].kind, VDOM_TOK_START_TAG);
	assert.equal(toks[2].name, 'div');
	assert.deepEqual(toks[2].attrs, [
		['id', 'root'],
		['disabled', ''],
	]);
	const scriptText = toks.find(
		(t, idx) =>
			t.kind === VDOM_TOK_TEXT &&
			toks[idx - 1]?.kind === VDOM_TOK_START_TAG &&
			toks[idx - 1]?.name === 'script',
	);
	assert.equal(scriptText?.text, 'if(a<b){x="</div>";}');
	assert.equal(toks[toks.length - 1].kind, VDOM_TOK_END_TAG);
	assert.equal(toks[toks.length - 1].name, 'div');
});
