import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const mediaPath = `${outDir}graphics-media-nonfinite.mjs`;

await esbuild.build({
	stdin: {
		contents:
			"export { webGL2OffsetView } from './src/vdom/WorkerGraphicsMediaApis.ts';",
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: mediaPath,
	logLevel: 'silent',
});

const { webGL2OffsetView } = await import(pathToFileURL(mediaPath).href);

test('webGL2OffsetView normalizes NaN and Infinity offset/length to 0', () => {
	const src = new Uint8Array([1, 2, 3, 4]);
	const infView = webGL2OffsetView(src, Number.POSITIVE_INFINITY, Number.NaN);
	assert.deepEqual(Array.from(infView), [1, 2, 3, 4]);

	const negView = webGL2OffsetView(src, -5, Number.POSITIVE_INFINITY);
	assert.deepEqual(Array.from(negView), [1, 2, 3, 4]);

	const subView = webGL2OffsetView(src, 1.9, 2.7);
	assert.deepEqual(Array.from(subView), [2, 3]);
});
