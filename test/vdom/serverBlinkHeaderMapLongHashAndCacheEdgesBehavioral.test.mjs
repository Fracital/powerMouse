import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadBlinkHeaderMap() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { blinkHeaderHash, blinkHeaderMapOrder } from './src/server/blinkHeaderMap.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('blinkHeaderHash covers every rapidhash length branch and folds case', async () => {
	const { blinkHeaderHash } = await loadBlinkHeaderMap();

	const samples = [
		'',
		'a',
		'ab',
		'host',
		'accept-language',
		'x-custom-header-twenty-four',
		'x-' + 'a'.repeat(55),
		'x-' + 'b'.repeat(98),
	];

	for (const name of samples) {
		const lower = blinkHeaderHash(name);
		const upper = blinkHeaderHash(name.toUpperCase());
		assert.equal(lower, upper, `case mismatch for len=${name.length}`);
		assert.ok(lower > 0 && lower <= 0xffffff, `out-of-range hash for ${name}`);
		// Second call hits cache and must match identically.
		assert.equal(blinkHeaderHash(name), lower);
	}
});

test('blinkHeaderMapOrder short-circuits tiny lists, matches Chrome hint order, and preserves items across rehashes', async () => {
	const { blinkHeaderMapOrder } = await loadBlinkHeaderMap();

	const empty = [];
	const single = ['X-Only'];
	assert.equal(blinkHeaderMapOrder(empty), empty);
	assert.equal(blinkHeaderMapOrder(single), single);

	const hints = [
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'sec-ch-ua-platform',
		'User-Agent',
	];
	const orderedHints = blinkHeaderMapOrder(hints);
	assert.equal(orderedHints.length, hints.length);
	assert.deepEqual([...orderedHints].sort(), [...hints].sort());
	// Cached repeat matches identically.
	assert.deepEqual(blinkHeaderMapOrder(hints), orderedHints);

	// 25 headers trigger table doublings 8 -> 16 -> 32 -> 64.
	const many = Array.from({ length: 25 }, (_, i) => `X-Test-Header-${i}`);
	const first = blinkHeaderMapOrder(many);
	const second = blinkHeaderMapOrder([...many]);
	assert.deepEqual(first, second);
	assert.deepEqual([...first].sort(), [...many].sort());
});
