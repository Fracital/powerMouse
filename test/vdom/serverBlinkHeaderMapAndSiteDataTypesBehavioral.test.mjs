import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-blink-sitedata-entry.mjs`;
const bundle = `${outDir}server-blink-sitedata.mjs`;

writeFileSync(
	entry,
	`export { blinkHeaderHash, blinkHeaderMapOrder } from ${JSON.stringify(`${root}src/server/blinkHeaderMap.ts`)};
export { siteDataTypes } from ${JSON.stringify(`${root}src/server/clearSiteData.ts`)};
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

const { blinkHeaderHash, blinkHeaderMapOrder, siteDataTypes } = await import(
	pathToFileURL(bundle).href
);

test('blinkHeaderHash handles 1-char, short, medium, and long names case-insensitively', () => {
	assert.equal(blinkHeaderHash('A'), blinkHeaderHash('a'));
	assert.equal(blinkHeaderHash('User-Agent'), blinkHeaderHash('user-agent'));
	for (const name of [
		'x',
		'accept',
		'sec-ch-ua-platform',
		'x-medium-header-name-12345',
		'x-very-long-header-name-spanning-over-forty-eight-bytes-easily',
	]) {
		const h = blinkHeaderHash(name);
		assert.ok(Number.isInteger(h) && h > 0 && h <= 0xffffff);
	}
});

test('blinkHeaderMapOrder produces deterministic permutation across table rehash', () => {
	assert.deepEqual(blinkHeaderMapOrder([]), []);
	assert.deepEqual(blinkHeaderMapOrder(['accept']), ['accept']);
	const input = [
		'sec-ch-ua-platform',
		'user-agent',
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'accept-language',
		'x-extra-1',
	];
	const first = blinkHeaderMapOrder(input);
	assert.equal(first.length, input.length);
	assert.deepEqual([...first].sort(), [...input].sort());
	assert.deepEqual(blinkHeaderMapOrder(input), first);
});

test('siteDataTypes extracts only properly quoted tokens', () => {
	assert.deepEqual([...siteDataTypes(null)], []);
	assert.deepEqual(
		[...siteDataTypes('  "cookies", unquoted, "storage" , "bad"extra, "*" ')],
		['cookies', 'storage', '*'],
	);
	assert.deepEqual([...siteDataTypes('cookies, storage')], []);
});
