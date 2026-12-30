import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-formats-turn-entry.mjs`;
const bundle = `${outDir}rtc-formats-turn.mjs`;

writeFileSync(
	entry,
	`export { parseParameters, parsePayloads } from ${JSON.stringify(`${root}src/rtc/formats.ts`)};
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

const { parseParameters, parsePayloads } = await import(
	pathToFileURL(bundle).href
);

test('parseParameters splits fmtp pairs, trims, skips bare tokens, and keeps __proto__ as data', () => {
	const params = parseParameters(
		'minptime=10; useinbandfec=1;stereo = 0;noequals;__proto__=evil;',
	);
	assert.equal(Object.getPrototypeOf(params), null);
	assert.equal(params.minptime, '10');
	assert.equal(params.useinbandfec, '1');
	assert.equal(params.stereo, '0');
	assert.equal('noequals' in params, false);
	assert.equal(params.__proto__, 'evil');
	assert.deepEqual(Object.keys(parseParameters('')), []);
	assert.equal(parseParameters('a=b=c').a, 'b=c');
});

test('parsePayloads handles empty entries, bad numbers, and commas inside fmtp', () => {
	assert.deepEqual(parsePayloads(''), []);
	assert.deepEqual(parsePayloads('||'), []);

	const list = parsePayloads(
		'111,opus,48000,2,minptime=10;useinbandfec=1|0,PCMU,8000',
	);
	assert.equal(list.length, 2);
	assert.equal(list[0].pt, 111);
	assert.equal(list[0].name, 'opus');
	assert.equal(list[0].clock, 48000);
	assert.equal(list[0].channels, 2);
	assert.equal(list[0].parameters.minptime, '10');
	assert.equal(list[1].pt, 0);
	assert.equal(list[1].channels, 1);
	assert.deepEqual(Object.keys(list[1].parameters), []);

	const odd = parsePayloads('x,VP8,abc,def,profile=1,2;level=3');
	assert.equal(Number.isNaN(odd[0].pt), true);
	assert.equal(odd[0].clock, 0);
	assert.equal(odd[0].channels, 1);
	assert.equal(odd[0].parameters.profile, '1,2');
	assert.equal(odd[0].parameters.level, '3');

	assert.equal(parsePayloads('96')[0].name, '');
});
