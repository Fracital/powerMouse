import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBlinkHeaderMap() {
	const entry = path.resolve('src/server/blinkHeaderMap.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('blinkHeaderHash is non-zero, 24-bit, and case-insensitive across all rapidhash length branches', async () => {
	const { blinkHeaderHash } = await loadBlinkHeaderMap();

	// Covers len=1 (rapidhashSmall), 2..8 (<=16B), 9..16 (17..32B), 17..24 (33..48B), >24 (>48B loop)
	const samples = [
		'a',
		'te',
		'via',
		'host',
		'range',
		'location',
		'authorization',
		'if-modified-since',
		'access-control-allow-origin',
		'x-very-long-custom-header-name-that-crosses-rapidhash-forty-eight-bytes',
	];
	for (const name of samples) {
		const hLower = blinkHeaderHash(name);
		const hUpper = blinkHeaderHash(name.toUpperCase());
		const hMixed = blinkHeaderHash(
			name
				.split('')
				.map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch))
				.join(''),
		);
		assert.equal(typeof hLower, 'number');
		assert.ok(hLower > 0 && hLower <= 0xffffff, `invalid hash for ${name}`);
		assert.equal(hUpper, hLower, `upper mismatch for ${name}`);
		assert.equal(hMixed, hLower, `mixed mismatch for ${name}`);
	}
});

test('blinkHeaderMapOrder preserves exact multiset and stays deterministic across table rehashes', async () => {
	const { blinkHeaderMapOrder } = await loadBlinkHeaderMap();

	// 4 (size 8), 5 (rehash -> 16), 9 (rehash -> 32), 20 (rehash -> 64)
	for (const count of [2, 4, 5, 9, 20]) {
		const names = Array.from({ length: count }, (_, i) => `x-hdr-${i}`);
		const ordered1 = blinkHeaderMapOrder(names);
		const ordered2 = blinkHeaderMapOrder([...names]);
		assert.equal(ordered1.length, count);
		assert.deepEqual(ordered1, ordered2);
		assert.deepEqual([...ordered1].sort(), [...names].sort());
	}

	// Duplicate names keep both entries
	const dup = blinkHeaderMapOrder(['set-cookie', 'host', 'set-cookie']);
	assert.equal(dup.length, 3);
	assert.deepEqual([...dup].sort(), ['host', 'set-cookie', 'set-cookie']);
});
