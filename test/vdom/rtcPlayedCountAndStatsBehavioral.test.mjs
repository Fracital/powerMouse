import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-played-stats-entry.mjs`;
const bundle = `${outDir}rtc-played-stats.mjs`;

writeFileSync(
	entry,
	`export { PlayedCount } from ${JSON.stringify(`${root}src/rtc/level.ts`)};
export { TransportStats } from ${JSON.stringify(`${root}src/rtc/stats.ts`)};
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

const { PlayedCount, TransportStats } = await import(
	pathToFileURL(bundle).href
);

test('PlayedCount tracks normal, concealed, and silent concealment events', () => {
	const pc = new PlayedCount();
	assert.equal(pc.stats.concealedSamples, 0);
	assert.equal(pc.stats.concealmentEvents, 0);

	// 480 frames at 48 kHz = 10 ms.
	pc.made(480, true, false, 48000, 0, 40);
	pc.made(480, true, true, 48000, 0, 40);
	assert.equal(pc.stats.concealmentEvents, 1);
	assert.equal(pc.stats.concealedSamples, 960);
	assert.equal(pc.stats.silentConcealedSamples, 480);

	pc.made(480, false, false, 48000, 15, 40);
	pc.made(480, true, false, 48000, 0, 40);
	assert.equal(pc.stats.concealmentEvents, 2);
	assert.equal(pc.stats.concealedSamples, 1440);
});

test('TransportStats reports clean initial state and ignores empty/unknown role inputs', () => {
	const ts = new TransportStats();
	assert.equal(ts.paired, false);
	assert.equal(ts.unanswered, null);

	const initial = ts.report();
	assert.equal(initial.iceRole, 'unknown');
	assert.equal(initial.dtlsRole, 'unknown');
	assert.deepEqual(initial.locals, []);
	assert.deepEqual(initial.remotes, []);
	assert.deepEqual(initial.pairs, []);
	assert.equal(initial.selected, null);
	assert.equal(initial.selectedChanges, 0);

	ts.offered(true);
	assert.equal(ts.report().iceRole, 'controlling');
	// Second offered() call does not override established role.
	ts.offered(false);
	assert.equal(ts.report().iceRole, 'controlling');
});
