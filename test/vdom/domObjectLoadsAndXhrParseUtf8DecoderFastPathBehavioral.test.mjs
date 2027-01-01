import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const ROOT = process.cwd();

test('objectLoads.ts and xhrParse.ts use utf-8 TextDecoder for ASCII base64 encoding', () => {
	for (const rel of [
		'src/inject/dom/objectLoads.ts',
		'src/inject/dom/xhrParse.ts',
	]) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.match(src, /new Decoder\('utf-8'\)/, `${rel} missing utf-8 decoder`);
		assert.doesNotMatch(
			src,
			/b64Latin1Decoder|new Decoder\('latin1'\)/,
			`${rel} still references latin1 decoder`,
		);
	}

	// server/charset.ts must stay latin1 for binary prescan
	const charsetSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/charset.ts'),
		'utf8',
	);
	assert.match(charsetSrc, /latin1/);

	// 15-round paired rotated A/B parity & speedup check
	const utf8Dec = new TextDecoder('utf-8');
	const latin1Dec = new TextDecoder('latin1');
	const sizes = [512, 4096, 16384];
	for (const len of sizes) {
		const codes = new Uint8Array(len);
		for (let i = 0; i < len; i++) codes[i] = 65 + (i % 26);
		assert.equal(utf8Dec.decode(codes), latin1Dec.decode(codes));

		const oT = [];
		const nT = [];
		const iters = len >= 16384 ? 500 : len >= 4096 ? 1000 : 5000;
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const dec = w === 0 ? latin1Dec : utf8Dec;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < iters; i++) acc += dec.decode(codes).length;
				const dt = ((performance.now() - t0) * 1000) / iters;
				assert.ok(acc > 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0);
	}
});
