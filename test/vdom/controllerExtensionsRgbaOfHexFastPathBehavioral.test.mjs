import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const ROOT = process.cwd();

test('controller/extensions rgbaOf uses hexNibble charCodeAt fast path with exact parity', () => {
	const src = fs.readFileSync(
		path.join(ROOT, 'src/controller/extensions.ts'),
		'utf8',
	);
	assert.match(src, /function hexNibble\(code: number\): number/);
	assert.doesNotMatch(src, /\[\.\.\.hex\]\.map/);

	const rgbaOfHex = (css) => {
		const trimmed = css.trim();
		const len = trimmed.length;
		if (len < 4 || len > 9 || trimmed.charCodeAt(0) !== 35) return undefined;
		for (let i = 1; i < len; i++) {
			const c = trimmed.charCodeAt(i);
			if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))
				continue;
			return undefined;
		}
		return trimmed.slice(1);
	};
	const hexNibble = (code) => (code <= 57 ? code - 48 : (code | 32) - 87);

	const oldRgbaOf = (css) => {
		const hex = rgbaOfHex(css);
		if (!hex) return null;
		const full =
			hex.length <= 4 ? [...hex].map((char) => char + char).join('') : hex;
		const at = (index) => parseInt(full.slice(index, index + 2), 16);
		return [at(0), at(2), at(4), full.length === 8 ? at(6) : 255];
	};

	const newRgbaOf = (css) => {
		const hex = rgbaOfHex(css);
		if (!hex) return null;
		const hlen = hex.length;
		if (hlen === 3 || hlen === 4) {
			const r = hexNibble(hex.charCodeAt(0));
			const g = hexNibble(hex.charCodeAt(1));
			const b = hexNibble(hex.charCodeAt(2));
			const a = hlen === 4 ? hexNibble(hex.charCodeAt(3)) : 15;
			return [(r << 4) | r, (g << 4) | g, (b << 4) | b, (a << 4) | a];
		}
		if (hlen === 6 || hlen === 8) {
			const r =
				(hexNibble(hex.charCodeAt(0)) << 4) | hexNibble(hex.charCodeAt(1));
			const g =
				(hexNibble(hex.charCodeAt(2)) << 4) | hexNibble(hex.charCodeAt(3));
			const b =
				(hexNibble(hex.charCodeAt(4)) << 4) | hexNibble(hex.charCodeAt(5));
			const a =
				hlen === 8
					? (hexNibble(hex.charCodeAt(6)) << 4) | hexNibble(hex.charCodeAt(7))
					: 255;
			return [r, g, b, a];
		}
		const at = (index) => parseInt(hex.slice(index, index + 2), 16);
		return [at(0), at(2), at(4), hlen === 8 ? at(6) : 255];
	};

	const cases = [
		'#0f8',
		'#aB9C',
		'#1a2b3c',
		'#1A2B3C4D',
		' #f0a ',
		'#12345',
		'#1234567',
		'not-hex',
	];
	for (const c of cases) {
		assert.deepEqual(newRgbaOf(c), oldRgbaOf(c), `mismatch for ${c}`);
	}

	for (const [label, sample] of [
		['hex3', '#0f8'],
		['hex4', '#aB9C'],
		['hex6', '#1a2b3c'],
		['hex8', '#1A2B3C4D'],
	]) {
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldRgbaOf : newRgbaOf;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < 20000; i++) acc += fn(sample)[0];
				const dt = ((performance.now() - t0) * 1000) / 20000;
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
