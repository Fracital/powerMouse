import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEvents() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnEvents.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualProgressEvent converts loaded and total as WebIDL unsigned long long', async () => {
	const { VirtualProgressEvent } = await loadEvents();

	// Values above 2^32 must not wrap mod 2^32.
	const big = new VirtualProgressEvent('progress', {
		lengthComputable: true,
		loaded: 5_000_000_000,
		total: 10_000_000_000,
	});
	assert.equal(big.lengthComputable, true);
	assert.equal(big.loaded, 5_000_000_000);
	assert.equal(big.total, 10_000_000_000);

	// Negative values wrap mod 2^64 (not 2^32); fractional values truncate.
	const neg = new VirtualProgressEvent('progress', {
		loaded: -1,
		total: 42.9,
	});
	assert.equal(neg.loaded, Number(BigInt.asUintN(64, -1n)));
	assert.equal(neg.total, 42);

	// Non-finite and -0.x values yield +0.
	const nonFinite = new VirtualProgressEvent('progress', {
		loaded: Number.NaN,
		total: -0.5,
	});
	assert.equal(Object.is(nonFinite.loaded, 0), true);
	assert.equal(Object.is(nonFinite.total, 0), true);
});
