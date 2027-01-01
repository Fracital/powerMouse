import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseSrcset, stringifySrcset } from './src/srcset.ts';
				export { parseRefresh } from './src/refresh.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('parseSrcset and stringifySrcset preserve CDN commas and strip data: trailing commas', async () => {
	const { parseSrcset, stringifySrcset } = await loadModules();

	const cdn =
		'https://cdn.example/w_100,h_100/a.jpg 1x, https://cdn.example/w_200,h_200/a.jpg 2x';
	const parsedCdn = parseSrcset(cdn);
	assert.deepEqual(parsedCdn, [
		{ url: 'https://cdn.example/w_100,h_100/a.jpg', density: 1 },
		{ url: 'https://cdn.example/w_200,h_200/a.jpg', density: 2 },
	]);
	assert.equal(stringifySrcset(parsedCdn), cdn);

	const dataUri = 'data:image/png;base64,AAAA, https://cdn.example/b.png 2x';
	assert.deepEqual(parseSrcset(dataUri), [
		{ url: 'data:image/png;base64,AAAA' },
		{ url: 'https://cdn.example/b.png', density: 2 },
	]);
});

test('parseRefresh handles semicolon, comma, quoted URL, reload-only, and leading NBSP', async () => {
	const { parseRefresh } = await loadModules();

	assert.deepEqual(parseRefresh('5; url=https://example.com/a'), {
		time: '5',
		url: 'https://example.com/a',
	});
	assert.deepEqual(parseRefresh('10, URL = "https://example.com/b"'), {
		time: '10',
		url: 'https://example.com/b',
	});
	assert.deepEqual(parseRefresh('3'), { time: '3', url: null });
	assert.deepEqual(parseRefresh('0; '), { time: '0', url: null });
	assert.deepEqual(parseRefresh("0; url='\u00a0javascript:alert(1)'"), {
		time: '0',
		url: '\u00a0javascript:alert(1)',
	});
});
