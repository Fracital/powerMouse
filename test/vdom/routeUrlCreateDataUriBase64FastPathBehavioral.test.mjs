import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadRouteUrl() {
	const entry = path.join(ROOT, 'src/routeURL.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { createDataURI, parseDataURI } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/routeURL.ts createDataURI base64 LUT matches Buffer/parseDataURI across lengths and UTF-8', async () => {
	const { createDataURI, parseDataURI } = await loadRouteUrl();

	for (const text of [
		'',
		'a',
		'ab',
		'abc',
		'Hello, world!',
		'cafe \u00e9 \u4e2d\u6587 \ud83d\ude80',
		'x'.repeat(1024),
		'y'.repeat(16384),
	]) {
		const expected = `data:text/plain;base64,${Buffer.from(text, 'utf8').toString('base64')}`;
		const actual = createDataURI({
			mime: 'text/plain',
			attributes: ['base64'],
			data: text,
		});
		assert.equal(actual, expected);
		assert.equal(parseDataURI(actual.slice(5)).data, text);
	}

	assert.equal(
		createDataURI({
			mime: 'text/plain',
			attributes: [],
			data: 'a b+c',
		}),
		'data:text/plain,a%20b%2Bc',
	);
});
