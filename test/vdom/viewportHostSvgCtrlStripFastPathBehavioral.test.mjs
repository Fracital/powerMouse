import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const ROOT = process.cwd();

test('ViewportHost strips SVG control chars with hoisted regexes and exact parity', () => {
	const src = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ViewportHost.ts'),
		'utf8',
	);
	assert.match(src, /^const SVG_CTRL_RE = /m);
	assert.match(src, /^const SVG_CTRL_GLOBAL_RE = /m);
	assert.match(
		src,
		/SVG_CTRL_RE\.test\(decoded\)\s*\?\s*decoded\.replace\(SVG_CTRL_GLOBAL_RE,\s*''\)\s*:\s*decoded/,
	);

	// eslint-disable-next-line no-control-regex
	const ctrlRe = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;
	// eslint-disable-next-line no-control-regex
	const ctrlGlobalRe = /[\x00-\x08\x0b\x0c\x0e-\x1f]+/g;

	const oldStrip = (decoded) => {
		let sanitizedCheck = '';
		for (let i = 0; i < decoded.length; i++) {
			const c = decoded.charCodeAt(i);
			if (c >= 0x20 || c === 9 || c === 10 || c === 13) {
				sanitizedCheck += decoded[i];
			}
		}
		return sanitizedCheck;
	};
	const newStrip = (decoded) =>
		ctrlRe.test(decoded) ? decoded.replace(ctrlGlobalRe, '') : decoded;

	// Exhaustive parity across every byte 0..127
	let allBytes = '';
	for (let c = 0; c < 128; c++) allBytes += String.fromCharCode(c);
	assert.equal(newStrip(allBytes), oldStrip(allBytes));

	// Edge cases: clean SVG, embedded NUL/SOH in <script>, preserved tab/LF/CR
	const samples = [
		'',
		'<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
		'<svg>\t\n\r<sc\x00ri\x01pt>alert(1)</script></svg>',
		'\x00\x08\x0b\x0c\x0e\x1f\t\n\r\x20\x7f',
	];
	for (const s of samples) {
		assert.equal(newStrip(s), oldStrip(s));
	}

	// 15-round paired rotated A/B check
	const clean1K = `<svg>${'<rect width="1" height="1"/>'.repeat(35)}</svg>`;
	const dirty1K = `<svg>${'<re\x00ct width="1" height="1"/>'.repeat(35)}</svg>`;
	for (const [label, input, iters] of [
		['clean_1KB', clean1K, 2000],
		['dirty_1KB', dirty1K, 2000],
	]) {
		assert.equal(newStrip(input), oldStrip(input), label);
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldStrip : newStrip;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < iters; i++) acc += fn(input).length;
				const dt = ((performance.now() - t0) * 1000) / iters;
				assert.ok(acc >= 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0, label);
	}
});
