import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const vdomMod = new WebAssembly.Module(
	fs.readFileSync('src/wasm/vdomCore.wasm'),
);
const vdom = new WebAssembly.Instance(vdomMod, {}).exports;
const enc = new TextEncoder();
const dec = new TextDecoder();

function tokenize(html) {
	const u8 = enc.encode(html);
	const p = vdom.alloc(u8.length);
	if (u8.length > 0) {
		new Uint8Array(vdom.memory.buffer, p, u8.length).set(u8);
	}
	const rc = vdom.tokenize_html(p, u8.length);
	assert.equal(rc, 0, 'tokenize_html failed');
	const buf = new Uint8Array(
		vdom.memory.buffer,
		vdom.out_ptr(),
		vdom.out_len(),
	).slice();
	vdom.dealloc(p, u8.length);
	vdom.clear_out();

	const dv = new DataView(buf.buffer);
	const count = dv.getUint32(0, true);
	let off = 4;
	const tokens = [];
	while (off < buf.length) {
		const kind = buf[off++];
		if (kind === 1) {
			const nlen = dv.getUint16(off, true);
			off += 2;
			const name = dec.decode(buf.subarray(off, off + nlen));
			off += nlen;
			const selfClosing = buf[off++] !== 0;
			const ac = dv.getUint16(off, true);
			off += 2;
			const attrs = [];
			for (let i = 0; i < ac; i++) {
				const kl = dv.getUint16(off, true);
				off += 2;
				const k = dec.decode(buf.subarray(off, off + kl));
				off += kl;
				const vl = dv.getUint32(off, true);
				off += 4;
				const v = dec.decode(buf.subarray(off, off + vl));
				off += vl;
				attrs.push([k, v]);
			}
			tokens.push({ kind: 'start', name, selfClosing, attrs });
		} else if (kind === 2) {
			const nlen = dv.getUint16(off, true);
			off += 2;
			const name = dec.decode(buf.subarray(off, off + nlen));
			off += nlen;
			tokens.push({ kind: 'end', name });
		} else if (kind === 3 || kind === 4) {
			const len = dv.getUint32(off, true);
			off += 4;
			const text = dec.decode(buf.subarray(off, off + len));
			off += len;
			tokens.push({ kind: kind === 3 ? 'text' : 'comment', text });
		} else if (kind === 5) {
			const nlen = dv.getUint16(off, true);
			off += 2;
			const text = dec.decode(buf.subarray(off, off + nlen));
			off += nlen;
			tokens.push({ kind: 'doctype', text });
		} else {
			throw new Error(`unexpected token kind ${kind}`);
		}
	}
	assert.equal(tokens.length, count, 'token count mismatch');
	return tokens;
}

function roundtripLz4(input) {
	const src = enc.encode(input);
	const p = vdom.alloc(src.length);
	if (src.length > 0) {
		new Uint8Array(vdom.memory.buffer, p, src.length).set(src);
	}
	assert.equal(vdom.lz4_compress(p, src.length), 0);
	const comp = new Uint8Array(
		vdom.memory.buffer,
		vdom.out_ptr(),
		vdom.out_len(),
	).slice();
	vdom.dealloc(p, src.length);
	vdom.clear_out();

	const cp = vdom.alloc(comp.length);
	if (comp.length > 0) {
		new Uint8Array(vdom.memory.buffer, cp, comp.length).set(comp);
	}
	assert.equal(vdom.lz4_decompress(cp, comp.length, src.length), 0);
	const out = new Uint8Array(
		vdom.memory.buffer,
		vdom.out_ptr(),
		vdom.out_len(),
	).slice();
	vdom.dealloc(cp, comp.length);
	vdom.clear_out();
	assert.equal(dec.decode(out), input);
}

describe('vdomCore.wasm HTML and LZ4 parity', () => {
	test('tokenizes rawtext, comments, SVG/MathML, entities, and UTF-8 accurately', () => {
		const doc =
			'<!DOCTYPE html>' +
			'<!-- ok --!>' +
			'<div data-x="🎉 &amp; 中文" class=box>hi 世界</div>' +
			'<script>if (a < b) { /* </scr */ }</script \n/>' +
			'<textarea><b>raw</b></TEXTAREA>' +
			'<svg><title><span>t</span></title><foreignObject><title><b>r</b></title></foreignObject></svg>' +
			'<math><mi>x</mi><mglyph/></math>';

		const tokens = tokenize(doc);
		assert.equal(tokens[0].kind, 'doctype');
		assert.equal(tokens[1].kind, 'comment');
		assert.equal(tokens[1].text, ' ok ');

		const divStart = tokens[2];
		assert.equal(divStart.kind, 'start');
		assert.equal(divStart.name, 'div');
		assert.deepEqual(divStart.attrs, [
			['data-x', '🎉 &amp; 中文'],
			['class', 'box'],
		]);
		assert.deepEqual(tokens[3], { kind: 'text', text: 'hi 世界' });
		assert.deepEqual(tokens[4], { kind: 'end', name: 'div' });

		const scriptIdx = tokens.findIndex(
			(t) => t.kind === 'start' && t.name === 'script',
		);
		assert.ok(scriptIdx >= 0);
		assert.equal(tokens[scriptIdx + 1].kind, 'text');
		assert.ok(tokens[scriptIdx + 1].text.includes('if (a < b)'));
		assert.deepEqual(tokens[scriptIdx + 2], { kind: 'end', name: 'script' });

		const taIdx = tokens.findIndex(
			(t) => t.kind === 'start' && t.name === 'textarea',
		);
		assert.ok(taIdx >= 0);
		assert.deepEqual(tokens[taIdx + 1], { kind: 'text', text: '<b>raw</b>' });
		assert.deepEqual(tokens[taIdx + 2], { kind: 'end', name: 'textarea' });

		const svgTitleIdx = tokens.findIndex(
			(t) => t.kind === 'start' && t.name === 'title',
		);
		assert.equal(tokens[svgTitleIdx + 1].kind, 'start');
		assert.equal(tokens[svgTitleIdx + 1].name, 'span');

		const foreignTitleIdx = tokens.findIndex(
			(t, i) => i > svgTitleIdx && t.kind === 'start' && t.name === 'title',
		);
		assert.deepEqual(tokens[foreignTitleIdx + 1], {
			kind: 'text',
			text: '<b>r</b>',
		});

		roundtripLz4(doc.repeat(12));
	});
});
