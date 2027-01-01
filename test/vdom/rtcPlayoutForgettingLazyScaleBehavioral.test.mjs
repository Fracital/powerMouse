import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadForgetting() {
	const src = `${fs.readFileSync('src/rtc/playout.ts', 'utf8')}\nexport { Forgetting };\n`;
	const built = await esbuild.build({
		stdin: {
			contents: src,
			resolveDir: `${process.cwd()}/src/rtc`,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('Forgetting lazy scale matches eager multiplies within 1e-12 across multiple rescales', async () => {
	const { Forgetting } = await loadForgetting();
	const forget = 0.983;
	const lazy = new Forgetting(forget);

	// Eager reference matching the original algorithm.
	const refBuckets = new Float64Array(100);
	let entries = 0;
	let keeps = 0;

	let maxErr = 0;
	let sawRescale = false;
	let prevScale = lazy.scale;

	for (let i = 0; i < 20000; i++) {
		const index = (i * 7 + (i >> 3)) % 100;
		for (let at = 0; at < 100; at++) refBuckets[at] *= keeps;
		refBuckets[index] += 1 - keeps;
		entries++;
		keeps = Math.min(forget, Math.max(0, 1 - 2 / (entries + 1)));

		lazy.add(index);
		if (lazy.scale > prevScale) sawRescale = true;
		prevScale = lazy.scale;

		if (i % 500 === 0 || i === 19999) {
			const s = lazy.scale;
			assert.ok(s > 0 && Number.isFinite(s));
			for (let j = 0; j < 100; j++) {
				const err = Math.abs(refBuckets[j] - lazy.buckets[j] * s);
				if (err > maxErr) maxErr = err;
			}
		}
	}

	assert.equal(sawRescale, true);
	assert.ok(maxErr < 1e-12, `maxErr=${maxErr}`);
});
