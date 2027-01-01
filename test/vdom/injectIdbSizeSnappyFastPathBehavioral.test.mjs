import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIdbSize() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/idbSize.ts'],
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

test('snappySize direct Uint8Array path matches generic Bytes closure path exactly', async () => {
	const { snappySize, recordSize } = await loadIdbSize();

	const rand = new Uint8Array(128 * 1024);
	let seed = 0x12345678;
	for (let i = 0; i < rand.length; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		rand[i] = seed >>> 24;
	}
	const comp = new Uint8Array(128 * 1024);
	for (let i = 0; i < comp.length; i++) {
		comp[i] = i & 0x3f;
	}

	assert.equal(
		snappySize(rand),
		snappySize({ length: rand.length, at: (i) => rand[i] }),
	);
	assert.equal(
		snappySize(comp),
		snappySize({ length: comp.length, at: (i) => comp[i] }),
	);
	assert.equal(
		snappySize(new Uint8Array(10)),
		snappySize({ length: 10, at: () => 0 }),
	);

	const tagOf = Object.prototype.toString;
	assert.equal(snappySize(comp), 6275);
	assert.ok(recordSize('k', rand, tagOf) > rand.length);
	assert.ok(recordSize('k', comp, tagOf) < comp.length / 4);
	const ascii = 'x'.repeat(100 * 1024);
	assert.ok(recordSize('k', ascii, tagOf) < ascii.length / 4);
	const wide = '\u0100'.repeat(60 * 1024);
	assert.ok(recordSize('k', wide, tagOf) < wide.length);
});
