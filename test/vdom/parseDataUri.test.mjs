import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const routePath = `${outDir}route-data-uri.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/routeURL.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: routePath,
	logLevel: 'silent',
});

const { parseDataURI } = await import(pathToFileURL(routePath).href);

test('parseDataURI handles missing comma without slicing trailing character into mime', () => {
	const res = parseDataURI('text/plain;charset=utf-8');
	assert.equal(res.mime, 'text/plain');
	assert.deepEqual(res.attributes, ['charset=utf-8']);
	assert.equal(res.data, '');

	const ok = parseDataURI('text/plain;charset=utf-8,hello%20world');
	assert.equal(ok.mime, 'text/plain');
	assert.deepEqual(ok.attributes, ['charset=utf-8']);
	assert.equal(ok.data, 'hello world');
});
