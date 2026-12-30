import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const codecPath = `${outDir}codecs-escape.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/Codecs.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: codecPath,
	logLevel: 'silent',
});

const { decodeCodecURI, encodeCodecURI } = await import(
	pathToFileURL(codecPath).href
);

test('decodeCodecURI preserves truncated or invalid $ escapes instead of emitting NUL', () => {
	assert.equal(decodeCodecURI('a$2fb'), 'a/b');
	assert.equal(decodeCodecURI('a$'), 'a$');
	assert.equal(decodeCodecURI('a$2'), 'a$2');
	assert.equal(decodeCodecURI('a$zzb'), 'a$zzb');
	assert.equal(
		decodeCodecURI(encodeCodecURI('https://a.test/x?y=1')),
		'https://a.test/x?y=1',
	);
});
