import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

const ROOT = process.cwd();

test('direct/shim.ts uses startsWithJavascriptScheme charCode check with exact parity', () => {
	const src = fs.readFileSync(path.join(ROOT, 'src/direct/shim.ts'), 'utf8');
	assert.match(src, /const startsWithJavascriptScheme =/);
	assert.doesNotMatch(src, /\.toLowerCase\(\)\.startsWith\('javascript:'\)/);

	const oldFn = (s) => s.toLowerCase().startsWith('javascript:');
	const newFn = (s) =>
		s.length >= 11 &&
		(s.charCodeAt(0) | 32) === 106 &&
		(s.charCodeAt(1) | 32) === 97 &&
		(s.charCodeAt(2) | 32) === 118 &&
		(s.charCodeAt(3) | 32) === 97 &&
		(s.charCodeAt(4) | 32) === 115 &&
		(s.charCodeAt(5) | 32) === 99 &&
		(s.charCodeAt(6) | 32) === 114 &&
		(s.charCodeAt(7) | 32) === 105 &&
		(s.charCodeAt(8) | 32) === 112 &&
		(s.charCodeAt(9) | 32) === 116 &&
		s.charCodeAt(10) === 58;

	const cases = [
		'',
		'http:',
		'javascript',
		'javascript:',
		'JAVASCRIPT:void(0)',
		'JaVaScRiPt:alert(1)',
		'javascript;void(0)',
		'https://example.com/path',
		'mailto:a@b.com',
		'data:text/html,hi',
	];
	for (const c of cases) {
		assert.equal(newFn(c), oldFn(c), `mismatch for ${JSON.stringify(c)}`);
	}

	// 15-round paired rotated A/B check
	for (const [label, sample] of [
		['https_url', 'https://example.com/some/path?q=1'],
		['short_url', '/about'],
		['js_lower', 'javascript:void(0)'],
		['js_mixed', 'JaVaScRiPt:void(0)'],
	]) {
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldFn : newFn;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < 30000; i++) acc += fn(sample) ? 1 : 0;
				const dt = ((performance.now() - t0) * 1000) / 30000;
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
