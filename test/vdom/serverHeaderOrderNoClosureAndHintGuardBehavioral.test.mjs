import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHeaderOrder() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { chromeOrderedHeaders } from './src/server/headerOrder.ts';`,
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

test('chromeOrderedHeaders hoisted helpers and hint guard preserve exact ordering with and without hints', async () => {
	const { chromeOrderedHeaders } = await loadHeaderOrder();

	const plainHeaders = new Headers({
		'user-agent': 'Mozilla/5.0',
		accept: '*/*',
		'sec-fetch-site': 'same-origin',
		'sec-fetch-mode': 'no-cors',
		'sec-fetch-dest': 'script',
		referer: 'https://example.com/',
		'accept-language': 'en-US,en;q=0.9',
	});
	const plainOut = chromeOrderedHeaders(plainHeaders, {
		navigation: false,
		destination: 'script',
		mode: 'no-cors',
		method: 'GET',
	});
	assert.deepEqual(
		plainOut.map(([k]) => k),
		[
			'User-Agent',
			'Accept',
			'Sec-Fetch-Site',
			'Sec-Fetch-Mode',
			'Sec-Fetch-Dest',
			'Referer',
			'Accept-Encoding',
			'Accept-Language',
		],
	);

	const hintedHeaders = new Headers({
		'user-agent': 'Mozilla/5.0',
		'sec-ch-ua': '"Chromium";v="157"',
		'sec-ch-ua-mobile': '?0',
		'sec-ch-ua-platform': '"Linux"',
		accept: 'text/html',
		'sec-fetch-dest': 'document',
		'x-custom-ext': '1',
	});
	const hintedOut = chromeOrderedHeaders(hintedHeaders, {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'GET',
	});
	assert.equal(hintedOut[0][0], 'sec-ch-ua');
	assert.equal(hintedOut[1][0], 'sec-ch-ua-mobile');
	assert.equal(hintedOut[2][0], 'sec-ch-ua-platform');
	assert.ok(hintedOut.some(([k, v]) => k === 'X-Custom-Ext' && v === '1'));
	assert.ok(hintedOut.some(([k, v]) => k === 'priority' && v === 'u=0, i'));
});
