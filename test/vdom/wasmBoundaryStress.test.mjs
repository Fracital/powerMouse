import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

function loadExports(path) {
	const mod = new WebAssembly.Module(fs.readFileSync(path));
	return new WebAssembly.Instance(mod, {}).exports;
}

const enc = new TextEncoder();

function encodeScopedCssRequest(css) {
	const prefix = enc.encode('d');
	const htmlClass = enc.encode('vdom-html');
	const bodyClass = enc.encode('vdom-body');
	const cssBytes = enc.encode(css);
	const total =
		4 +
		4 +
		prefix.length +
		4 +
		htmlClass.length +
		4 +
		bodyClass.length +
		4 +
		4 +
		4 +
		cssBytes.length;
	const buf = new Uint8Array(total);
	const dv = new DataView(buf.buffer);
	let off = 0;
	// flags: namespaceCustomProps | scopeViewportUnits | scopeRemUnits | hoistFontFaces | hoistProperties
	dv.setUint32(off, 1 | 2 | 4 | 8 | 16, true);
	off += 4;
	for (const part of [prefix, htmlClass, bodyClass]) {
		dv.setUint32(off, part.length, true);
		off += 4;
		buf.set(part, off);
		off += part.length;
	}
	// shared keyframes count = 0, shared fonts count = 0
	dv.setUint32(off, 0, true);
	off += 4;
	dv.setUint32(off, 0, true);
	off += 4;
	dv.setUint32(off, cssBytes.length, true);
	off += 4;
	buf.set(cssBytes, off);
	return buf;
}

describe('WASM boundary stress', () => {
	test('vdomCore.wasm handles deep nesting, 100KB text, and invalid UTF-8', () => {
		const vdom = loadExports('src/wasm/vdomCore.wasm');
		const tokenize = (input) => {
			const u8 = typeof input === 'string' ? enc.encode(input) : input;
			const p = vdom.alloc(u8.length);
			if (u8.length > 0) {
				new Uint8Array(vdom.memory.buffer, p, u8.length).set(u8);
			}
			const rc = vdom.tokenize_html(p, u8.length);
			const outLen = vdom.out_len();
			vdom.dealloc(p, u8.length);
			vdom.clear_out();
			return { rc, outLen };
		};

		const deepDiv = tokenize(
			'<div>'.repeat(1200) + 'deep' + '</div>'.repeat(1200),
		);
		assert.equal(deepDiv.rc, 0);
		assert.ok(deepDiv.outLen > 0);

		const deepSvg = tokenize(
			'<svg>'.repeat(1000) + 'x' + '</svg>'.repeat(1000),
		);
		assert.equal(deepSvg.rc, 0);
		assert.ok(deepSvg.outLen > 0);

		const hugeText = tokenize('<p>' + 'a'.repeat(100 * 1024) + '</p>');
		assert.equal(hugeText.rc, 0);
		assert.ok(hugeText.outLen >= 100 * 1024);

		const invalidUtf8 = tokenize(
			new Uint8Array([0x3c, 0x64, 0x69, 0x76, 0x3e, 0xff, 0xfe, 0x80]),
		);
		assert.equal(invalidUtf8.rc, -1);
		assert.equal(invalidUtf8.outLen, 0);
	});

	test('scopedCss.wasm handles deep nesting, 200-deep var(), and invalid UTF-8', () => {
		const sc = loadExports('src/wasm/scopedCss.wasm');
		const run = (reqBytes) => {
			const p = sc.alloc(reqBytes.length);
			new Uint8Array(sc.memory.buffer, p, reqBytes.length).set(reqBytes);
			const rc = sc.scope_css(p, reqBytes.length);
			const outLen = sc.out_len();
			sc.dealloc(p, reqBytes.length);
			return { rc, outLen };
		};

		const cases = [
			'@media screen { '.repeat(80) + '.x { color: red; }' + ' }'.repeat(80),
			'@supports (display: block) { '.repeat(80) +
				'.x { color: red; }' +
				' }'.repeat(80),
			'@layer a { '.repeat(80) + '.x { color: red; }' + ' }'.repeat(80),
			'.x { color-scheme: ' +
				'var(--a, '.repeat(200) +
				'light dark' +
				')'.repeat(200) +
				'; }',
			'.x { color: ' +
				'var(--a, '.repeat(200) +
				'red' +
				')'.repeat(200) +
				'; }',
		];
		for (const css of cases) {
			const res = run(encodeScopedCssRequest(css));
			assert.equal(res.rc, 0);
			assert.ok(res.outLen > 0);
		}

		const badUtf8 = new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0, 0xff, 0, 0, 0, 0]);
		const badRes = run(badUtf8);
		assert.equal(badRes.rc, 2);
	});

	test('lowerer.wasm handles 300-deep parens and blocks without trapping', () => {
		const low = loadExports('src/wasm/lowerer.wasm');
		const run = (js) => {
			const u8 = enc.encode(js);
			const p = low.alloc(u8.length);
			new Uint8Array(low.memory.buffer, p, u8.length).set(u8);
			const rc = low.lower(p, u8.length, 0);
			low.dealloc(p, u8.length);
			low.clear_out();
			return rc;
		};

		const deepParens =
			'var x = ' + '('.repeat(300) + '1' + ')'.repeat(300) + ';';
		const deepBlocks = '{'.repeat(300) + 'var y = 1;' + '}'.repeat(300);
		assert.equal(typeof run(deepParens), 'number');
		assert.equal(typeof run(deepBlocks), 'number');
	});
});
