import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-playout-stun6-entry.mjs`;
const bundle = `${outDir}rtc-playout-stun6.mjs`;

writeFileSync(
	entry,
	`export { encodeAddress, decodeAddress, transactionId } from ${JSON.stringify(`${root}src/rtc/stun.ts`)};
export { Playout } from ${JSON.stringify(`${root}src/rtc/playout.ts`)};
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

const { encodeAddress, decodeAddress, transactionId, Playout } = await import(
	pathToFileURL(bundle).href
);

test('stun encodeAddress and decodeAddress handle IPv6 round-trip and reject malformed hosts', () => {
	const id = transactionId();
	const encoded = encodeAddress('2001:db8::1', 5349, id);
	assert.ok(encoded);
	assert.equal(encoded.length, 20);
	assert.equal(encoded[1], 0x02);
	const decoded = decodeAddress(encoded, id, true);
	assert.deepEqual(decoded, {
		address: '2001:db8:0:0:0:0:0:1',
		port: 5349,
	});

	assert.equal(encodeAddress('example.com', 3478, id), null);
	assert.equal(encodeAddress('999.0.0.1', 3478, id), null);
	assert.equal(encodeAddress('1.2.3', 3478, id), null);
	assert.equal(encodeAddress('2001::db8::1', 3478, id), null);
	assert.equal(encodeAddress('2001:zzzz::1', 3478, id), null);

	// Truncated IPv6 attribute (< 20 bytes) returns null.
	assert.equal(decodeAddress(encoded.subarray(0, 12), id, true), null);
	// Truncated buffer (< 8 bytes) returns null.
	assert.equal(decodeAddress(new Uint8Array(4), id, true), null);
});

test('Playout tracks stretched insertion/removal, dueIn, and reset semantics', () => {
	const discarded = [];
	const playout = new Playout({
		rate: 48,
		initialMs: 40,
		maxMs: 200,
		discard: (v) => discarded.push(v),
	});
	playout.push(0, 960, 'f0', 0);
	playout.push(1920, 960, 'f2', 40);
	assert.equal(playout.take(), 'f0');
	assert.equal(playout.take(), 'f2');
	assert.equal(playout.take(), null);
	assert.equal(playout.stats.played, 2);

	playout.stretched(10, 50);
	playout.stretched(-5, 60);
	assert.equal(playout.stats.insertedMs, 10);
	assert.equal(playout.stats.removedMs, 5);

	// reset() resets #next so a restarted timeline starting at 0 is not discarded as late.
	playout.reset();
	playout.push(0, 960, 'after-reset', 100);
	assert.equal(playout.held, 1);
	assert.equal(playout.dueIn(960, 100, 110), 30);
	assert.equal(playout.take(), 'after-reset');
	assert.deepEqual(discarded, []);
});
