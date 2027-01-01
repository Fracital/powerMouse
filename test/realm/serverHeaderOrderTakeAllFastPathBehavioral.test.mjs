import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadHeaderOrder() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { chromeOrderedHeaders } from './src/server/headerOrder.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('chromeOrderedHeaders: orders navigation, preflight, and subresource headers without dropping any', async () => {
	const { chromeOrderedHeaders } = await loadHeaderOrder();

	const navHeaders = new Headers({
		'user-agent': 'UA',
		accept: 'text/html',
		'sec-fetch-site': 'none',
		'x-extra': '1',
	});
	const nav = chromeOrderedHeaders(navHeaders, {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'GET',
	});
	const navNames = nav.map(([k]) => k.toLowerCase());
	assert.ok(navNames.indexOf('user-agent') < navNames.indexOf('accept'));
	assert.ok(navNames.indexOf('accept') < navNames.indexOf('x-extra'));
	assert.ok(navNames.indexOf('x-extra') < navNames.indexOf('sec-fetch-site'));
	assert.ok(navNames.includes('accept-encoding'));
	assert.ok(navNames.includes('priority'));

	const preflight = chromeOrderedHeaders(
		new Headers({
			origin: 'https://app.example',
			'access-control-request-method': 'POST',
			'user-agent': 'UA',
			'sec-fetch-mode': 'cors',
			'sec-fetch-site': 'cross-site',
			'x-keep': 'yes',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'OPTIONS',
			preflight: true,
		},
	);
	const pfNames = preflight.map(([k]) => k.toLowerCase());
	assert.ok(
		pfNames.indexOf('sec-fetch-mode') < pfNames.indexOf('sec-fetch-site'),
	);
	assert.ok(pfNames.includes('x-keep'));

	const sub = chromeOrderedHeaders(
		new Headers({
			'user-agent': 'UA',
			accept: 'application/json',
			'x-token': 'abc',
			'sec-fetch-mode': 'cors',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'GET',
		},
	);
	const subNames = sub.map(([k]) => k.toLowerCase());
	assert.ok(subNames.includes('x-token'));
	assert.ok(subNames.includes('accept'));
	assert.ok(subNames.indexOf('accept') < subNames.indexOf('sec-fetch-mode'));
});
