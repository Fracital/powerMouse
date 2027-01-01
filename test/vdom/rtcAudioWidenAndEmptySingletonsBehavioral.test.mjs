import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function extractWiden() {
	const src = readFileSync(`${rootDir}/src/rtc/audio.ts`, 'utf8');
	assert.match(src, /const EMPTY_U8 = new Uint8Array\(0\);/);
	assert.match(src, /const EMPTY_F32 = new Float32Array\(0\);/);
	assert.match(
		src,
		/const done = this\.#stretch\(EMPTY_F32, 0, channels, op\);/,
	);
	assert.match(
		src,
		/const views: Float32Array<ArrayBuffer>\[\] = new Array\(channels\);/,
	);
	const start = src.indexOf('\t#widen(samples: Float32Array');
	assert.ok(start > 0, '#widen not found');
	const end = src.indexOf('\n\t}', start);
	assert.ok(end > start, 'end of #widen not found');
	const method = src.slice(start, end + 3).replace('#widen(', 'widen(');
	const js = ts.transpileModule(
		`class H { #previous = 0; get previous() { return this.#previous; } set previous(v) { this.#previous = v; }\n${method}\n}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	return new Function(`${js}; return H;`)();
}

test('rtc audio #widen matches linear interpolation within float32 epsilon and preserves previous sample', () => {
	const H = extractWiden();
	const h = new H();
	const samples = new Float32Array([0.6, -0.3, 0.9, 0.0]);
	const by = 6;
	const got = h.widen(samples, by);
	assert.equal(got.length, samples.length * by);

	let prev = 0;
	for (let at = 0; at < samples.length; at++) {
		const step = (samples[at] - prev) / by;
		for (let k = 0; k < by; k++) {
			const expected = Math.fround(prev + step * (k + 1));
			assert.ok(
				Math.abs(got[at * by + k] - expected) < 1e-6,
				`mismatch at ${at * by + k}: got=${got[at * by + k]} expected=${expected}`,
			);
		}
		prev = samples[at];
	}
	assert.equal(h.previous, 0.0);

	// Subsequent call continues from preserved previous sample
	const next = h.widen(new Float32Array([1.0]), 2);
	assert.ok(Math.abs(next[0] - 0.5) < 1e-6);
	assert.ok(Math.abs(next[1] - 1.0) < 1e-6);
	assert.equal(h.previous, 1.0);
});
