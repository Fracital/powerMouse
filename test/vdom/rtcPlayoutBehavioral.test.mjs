import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-playout-entry.mjs`;
const bundle = `${outDir}rtc-playout.mjs`;

writeFileSync(
	entry,
	`export { Playout } from ${JSON.stringify(`${root}src/rtc/playout.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { Playout } = await import(pathToFileURL(bundle).href);

test('Playout orders pushed frames, counts late packets, and clears cleanly', () => {
	const discarded = [];
	const playout = new Playout({
		rate: 48,
		initialMs: 60,
		maxMs: 200,
		discard: (v) => discarded.push(v),
	});
	assert.equal(playout.held, 0);
	assert.equal(playout.take(), null);

	// 20 ms frames at 48 kHz = 960 units each.
	playout.push(960, 960, 'second', 20);
	playout.push(0, 960, 'first', 20);
	assert.equal(playout.held, 2);
	assert.equal(playout.take(), 'first');
	assert.equal(playout.take(), 'second');
	assert.equal(playout.stats.played, 2);

	// Late frame before #next (1920) is discarded and counted.
	playout.push(0, 960, 'late', 40);
	assert.equal(playout.stats.late, 1);
	assert.deepEqual(discarded, ['late']);

	playout.push(1920, 960, 'pending', 60);
	assert.equal(playout.held, 1);
	playout.clear();
	assert.equal(playout.held, 0);
	assert.deepEqual(discarded, ['late', 'pending']);
});

test('Playout enforces maxMs cap by dropping old frames', () => {
	const discarded = [];
	const playout = new Playout({
		rate: 48,
		initialMs: 40,
		maxMs: 60,
		discard: (v) => discarded.push(v),
	});
	for (let i = 0; i < 6; i++) {
		playout.push(i * 960, 960, `f${i}`, i * 20);
	}
	assert.ok(playout.stats.dropped > 0);
	assert.ok(discarded.length > 0);
	playout.clear();
	assert.equal(playout.held, 0);
});
