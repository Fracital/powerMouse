import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const codecPath = `${outDir}codecs-unicode-roundtrip.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/Codecs.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: codecPath,
	logLevel: 'silent',
});

const { decodeCodecURI, encodeCodecURI, validCodecURI } = await import(
	pathToFileURL(codecPath).href
);

test('encodeCodecURI and decodeCodecURI round-trip Latin-1, BMP, and surrogate pairs', () => {
	const samples = [
		'',
		'https://example.com/path?a=1&b=2#frag',
		'https://example.com/caf\u00e9/\u00ff',
		'https://example.com/\u20ac/\u4e2d\u6587',
		'https://example.com/\ud83d\ude80/launch',
		'a$b$u0041$u12$uzz12$',
	];
	for (const sample of samples) {
		const encoded = encodeCodecURI(sample);
		assert.equal(
			validCodecURI(encoded.replaceAll('$', '')),
			true,
			`unexpected chars in ${encoded}`,
		);
		assert.equal(decodeCodecURI(encoded), sample);
	}
});

test('decodeCodecURI preserves malformed $u escapes', () => {
	assert.equal(decodeCodecURI('$u'), '$u');
	assert.equal(decodeCodecURI('$u12'), '$u12');
	assert.equal(decodeCodecURI('$u12zz'), '$u12zz');
	assert.equal(decodeCodecURI('x$u4e2dy'), 'x\u4e2dy');
	assert.equal(decodeCodecURI('x$u0100y'), 'x\u0100y');
});
