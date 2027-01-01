import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { siteDataTypes } = await loadModule('src/server/clearSiteData.ts');
const {
	CHROME_ACCEPT_ENCODING,
	chromePriority,
	queueUrgency,
	chromeOrderedHeaders,
} = await loadModule('src/server/headerOrder.ts');

describe('src/server/clearSiteData siteDataTypes', () => {
	test('parses quoted types only and ignores unquoted or malformed entries', () => {
		assert.deepEqual([...siteDataTypes(null)], []);
		assert.deepEqual([...siteDataTypes('')], []);
		assert.deepEqual([...siteDataTypes('cookies, storage')], []);
		assert.deepEqual(
			[...siteDataTypes(' "cookies", unquoted, "storage", "a"b" , "*" ')],
			['cookies', 'storage', '*'],
		);
	});
});

describe('src/server/headerOrder', () => {
	test('computes Chrome priority and HTTP/1 queue urgency by request shape', () => {
		assert.equal(
			chromePriority({
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'GET',
			}),
			'u=0, i',
		);
		assert.equal(
			chromePriority({
				navigation: false,
				destination: 'style',
				mode: 'no-cors',
				method: 'GET',
			}),
			'u=0',
		);
		assert.equal(
			chromePriority({
				navigation: false,
				destination: 'script',
				mode: 'no-cors',
				method: 'GET',
			}),
			null,
		);
		assert.equal(
			chromePriority({
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
			}),
			'i',
		);
		assert.equal(
			chromePriority({
				navigation: false,
				destination: 'worker',
				mode: 'same-origin',
				method: 'GET',
			}),
			'u=4, i',
		);
		assert.equal(
			chromePriority({
				navigation: false,
				destination: 'empty',
				mode: 'cors',
				method: 'GET',
			}),
			'u=1, i',
		);

		assert.equal(
			queueUrgency({
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'GET',
			}),
			0,
		);
		assert.equal(
			queueUrgency({
				navigation: false,
				destination: 'script',
				mode: 'no-cors',
				method: 'GET',
			}),
			2,
		);
		assert.equal(
			queueUrgency({
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
			}),
			3,
		);
		assert.equal(
			queueUrgency({
				navigation: false,
				destination: 'worker',
				mode: 'same-origin',
				method: 'GET',
			}),
			4,
		);
	});

	test('orders preflight and navigation headers with Accept-Encoding and Priority', () => {
		const preflight = chromeOrderedHeaders(
			new Headers({
				'access-control-request-method': 'POST',
				origin: 'https://app.example',
				'user-agent': 'UA',
				'sec-fetch-site': 'cross-site',
				'sec-fetch-mode': 'cors',
				'sec-fetch-dest': 'empty',
			}),
			{
				navigation: false,
				destination: 'empty',
				mode: 'cors',
				method: 'OPTIONS',
				preflight: true,
			},
		);
		const preflightNames = preflight.map(([name]) => name);
		assert.ok(
			preflightNames.indexOf('Sec-Fetch-Mode') <
				preflightNames.indexOf('Sec-Fetch-Site'),
		);
		assert.equal(
			preflight.find(([name]) => name === 'Accept-Encoding')?.[1],
			CHROME_ACCEPT_ENCODING,
		);

		const nav = chromeOrderedHeaders(
			new Headers({
				accept: 'text/html',
				'user-agent': 'UA',
				'sec-ch-ua-platform': '"Linux"',
				'x-custom-test': '1',
			}),
			{
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'POST',
			},
		);
		const navMap = new Map(nav);
		assert.equal(navMap.get('Cache-Control'), 'max-age=0');
		assert.equal(navMap.get('priority'), 'u=0, i');
		assert.equal(navMap.get('X-Custom-Test'), '1');
		assert.equal(navMap.get('sec-ch-ua-platform'), '"Linux"');
	});
});
