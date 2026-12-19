import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';

const WASM_PATH = resolve('src/wasm/lowerer.wasm');
const WASM_BYTES = readFileSync(WASM_PATH);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function runWasmLower(source, allowSloppy = true) {
	const inst = new WebAssembly.Instance(WASM_MODULE, {});
	const ex = inst.exports;
	const input = Buffer.from(source, 'utf8');
	const ptr = ex.alloc(input.length);
	new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
	const t0 = performance.now();
	const rc = ex.lower(ptr, input.length, allowSloppy ? 1 : 0);
	const elapsedMs = performance.now() - t0;
	const outPtr = ex.out_ptr();
	const outLen = ex.out_len();
	const output = Buffer.from(ex.memory.buffer, outPtr, outLen).toString('utf8');
	const peakWasmMB = ex.memory.buffer.byteLength / (1024 * 1024);
	ex.dealloc(ptr, input.length);
	ex.clear_out();
	return { rc, output, elapsedMs, peakWasmMB, outLen };
}

function makeSyntheticBundle(targetBytes) {
	const header = `(self.webpackChunkapp=self.webpackChunkapp||[]).push([[42],{\n`;
	const footer = `\n}]);\n;var __count=0;for(var __k in self.webpackChunkapp[0][1]){__count++;}\n;__count;\n;undefined;`;
	const chunks = [header];
	let size = header.length + footer.length;
	let id = 1000;
	while (size < targetBytes) {
		const mod = `${id}:function(e,t,n){"use strict";var i=Object.prototype.hasOwnProperty,a=Array.isArray;function r(x,y){if(typeof x==="undefined")return null;var m=new Map();m.set("k",Math.max(1,Number(y)||0));return JSON.stringify({a:String(x),b:a(y),c:i.call(m,"size")})}t.r=r;},\n`;
		chunks.push(mod);
		size += mod.length;
		id++;
	}
	chunks.push(footer);
	return chunks.join('');
}

describe('Wave 33 Rust lowerer zero-copy & fast-hash perf + correctness', () => {
	test('lowerer.wasm contains zero stomp or powermouse strings', () => {
		const ascii = WASM_BYTES.toString('latin1');
		assert.equal(/stomp|powermouse/i.test(ascii), false);
	});

	test('ScopeBindings promotes cleanly past 8 bindings and preserves local vs free global resolution', () => {
		const src = [
			'function many(a,b,c,d,e,f,g,h,i,j,k) {',
			'  var l = 1, m = 2;',
			'  let n = 3;',
			'  return a+b+c+d+e+f+g+h+i+j+k+l+m+n+freeOne+window.location.href;',
			'}',
			';undefined;',
		].join('\n');
		const { rc, output } = runWasmLower(src, false);
		assert.equal(rc, 0);
		assert.ok(
			output.includes(
				"a+b+c+d+e+f+g+h+i+j+k+l+m+n+('freeOne' in __vdom_lex__?__vdom_lex__:__vdom_env__).freeOne+__vdom_env__.window.location.href;",
			),
			`Unexpected output: ${output}`,
		);
	});

	test('handles Unicode-escaped identifiers, hoisted functions, classes, and typeof document.all', () => {
		const src = [
			'var \\u0061 = greet();',
			'function greet() { return ext(\\u0062); }',
			'class Widget { static self = Widget; }',
			'var t = typeof document.all;',
			';undefined;',
		].join('\n');
		const { rc, output } = runWasmLower(src, false);
		assert.equal(rc, 0);
		assert.ok(
			output.includes('("a" in __vdom_env__||(__vdom_env__.a=void 0));'),
		);
		assert.ok(output.includes('__vdom_env__.greet=function greet()'));
		assert.ok(
			output.includes("('b' in __vdom_lex__?__vdom_lex__:__vdom_env__).b"),
		);
		assert.ok(
			output.includes(
				'__vdom_lex__.Widget=class Widget { static self = Widget; };',
			),
		);
		assert.ok(
			output.includes(
				"typeof((__a=>__a===__vdom_env__.document?void 0:__a.all)(('document' in __vdom_lex__?__vdom_lex__:__vdom_env__).document))",
			),
		);
	});

	test('perf: 2 MB and 13.6 MB bundles lower well within latency and peak WASM memory budgets', () => {
		const bundle2MB = makeSyntheticBundle(2 * 1024 * 1024);
		const r2 = runWasmLower(bundle2MB, true);
		assert.equal(r2.rc, 0);
		assert.ok(r2.outLen > bundle2MB.length);
		assert.ok(
			r2.elapsedMs < 300,
			`Expected 2 MB lower < 300ms, got ${r2.elapsedMs.toFixed(1)}ms`,
		);
		assert.ok(
			r2.peakWasmMB < 64,
			`Expected 2 MB peak WASM < 64 MB, got ${r2.peakWasmMB.toFixed(1)} MB`,
		);

		const bundle13MB = makeSyntheticBundle(Math.round(13.6 * 1024 * 1024));
		const r13 = runWasmLower(bundle13MB, true);
		assert.equal(r13.rc, 0);
		assert.ok(r13.outLen > bundle13MB.length);
		assert.ok(
			r13.elapsedMs < 1200,
			`Expected 13.6 MB lower < 1200ms, got ${r13.elapsedMs.toFixed(1)}ms`,
		);
		assert.ok(
			r13.peakWasmMB < 400,
			`Expected 13.6 MB peak WASM < 400 MB, got ${r13.peakWasmMB.toFixed(1)} MB`,
		);
	});
});
