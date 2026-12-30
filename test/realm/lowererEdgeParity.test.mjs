import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const lowMod = new WebAssembly.Module(fs.readFileSync('src/wasm/lowerer.wasm'));
const low = new WebAssembly.Instance(lowMod, {}).exports;
const enc = new TextEncoder();
const dec = new TextDecoder();

function runLower(js, flags = 0) {
	const u8 = enc.encode(js);
	const p = low.alloc(u8.length);
	if (u8.length > 0) {
		new Uint8Array(low.memory.buffer, p, u8.length).set(u8);
	}
	const rc = low.lower(p, u8.length, flags);
	const out = dec.decode(
		new Uint8Array(low.memory.buffer, low.out_ptr(), low.out_len()).slice(),
	);
	low.dealloc(p, u8.length);
	low.clear_out();
	return { rc, out };
}

describe('lowerer.wasm edge-case parity', () => {
	test('lowers UTF-8, BOM, regex comments, private fields, numeric sep, logical assign, and yield*', () => {
		const cases = [
			'\uFEFFvar s = "/* not a comment */ 🎉 中文";',
			'var r = /\\/\\* not a comment \\*\\//g;',
			'var 日本語 = "ok"; var t = 日本語;',
			'class P { #v = 1_000; get(o) { return o?.#v ?? 0; } }',
			'function* g() { yield* [1, 2, 3]; }',
			'var r = 0; let a = 0; a ||= 5; a &&= 6; a ??= 7; r = a;',
			'function f() { return /a\\/b/gi.test("a/b"); }',
		];
		for (const src of cases) {
			const res = runLower(src, 0);
			assert.equal(res.rc, 0, `expected rc=0 for ${src}, got ${res.out}`);
			assert.ok(res.out.length > 0);
			new Function('__vdom_env__', '__vdom_lex__', res.out);
		}
	});

	test('bails cleanly on with, direct eval, and import.meta', () => {
		const bailCases = [
			'with (obj) { x = 1; }',
			'function f() { return eval("1 + 2"); }',
			'var u = import.meta.url;',
		];
		for (const src of bailCases) {
			const res = runLower(src, 0);
			assert.notEqual(res.rc, 0, `expected bailout for ${src}`);
			assert.ok(res.out.length > 0);
		}
	});
});
