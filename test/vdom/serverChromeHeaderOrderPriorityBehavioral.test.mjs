import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					CHROME_ACCEPT_ENCODING,
					chromePriority,
					queueUrgency,
					chromeOrderedHeaders,
				} from './src/server/headerOrder.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('chromePriority and queueUrgency map request shapes to Chrome defaults', async () => {
	const { chromePriority, queueUrgency } = await loadModule();
	const cases = [
		[
			{
				navigation: true,
				destination: 'document',
				mode: 'navigate',
				method: 'GET',
			},
			'u=0, i',
			0,
		],
		[
			{
				navigation: false,
				destination: 'style',
				mode: 'no-cors',
				method: 'GET',
			},
			'u=0',
			0,
		],
		[
			{ navigation: false, destination: 'font', mode: 'cors', method: 'GET' },
			'u=0',
			0,
		],
		[
			{
				navigation: false,
				destination: 'script',
				mode: 'no-cors',
				method: 'GET',
			},
			null,
			2,
		],
		[
			{
				navigation: false,
				destination: 'serviceworker',
				mode: 'same-origin',
				method: 'GET',
			},
			null,
			3,
		],
		[
			{
				navigation: false,
				destination: 'image',
				mode: 'no-cors',
				method: 'GET',
			},
			'i',
			3,
		],
		[
			{
				navigation: false,
				destination: 'report',
				mode: 'no-cors',
				method: 'POST',
			},
			'u=4, i',
			4,
		],
		[
			{
				navigation: false,
				destination: 'worker',
				mode: 'same-origin',
				method: 'GET',
			},
			'u=4, i',
			4,
		],
		[
			{ navigation: false, destination: 'empty', mode: 'cors', method: 'GET' },
			'u=1, i',
			1,
		],
	];
	for (const [shape, prio, urgency] of cases) {
		assert.equal(chromePriority(shape), prio);
		assert.equal(queueUrgency(shape), urgency);
	}
});

test('chromeOrderedHeaders orders navigation, preflight, and cache-mode fields', async () => {
	const { chromeOrderedHeaders, CHROME_ACCEPT_ENCODING } = await loadModule();

	const navHeaders = new Headers({
		cookie: 'sid=1',
		accept: 'text/html',
		'user-agent': 'Mozilla/5.0',
		'sec-fetch-mode': 'navigate',
	});
	const navOut = chromeOrderedHeaders(navHeaders, {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'POST',
	});
	const navNames = navOut.map(([k]) => k);
	const idx = (n) => navNames.indexOf(n);
	assert.equal(navOut[idx('Cache-Control')][1], 'max-age=0');
	assert.equal(navOut[idx('Accept-Encoding')][1], CHROME_ACCEPT_ENCODING);
	assert.equal(navOut[idx('priority')][1], 'u=0, i');
	assert.ok(idx('User-Agent') < idx('Accept'));
	assert.ok(idx('Accept') < idx('Sec-Fetch-Mode'));
	assert.ok(idx('Sec-Fetch-Mode') < idx('Accept-Encoding'));
	assert.ok(idx('Accept-Encoding') < idx('Cookie'));
	assert.ok(idx('Cookie') < idx('priority'));

	const preOut = chromeOrderedHeaders(
		new Headers({
			'sec-fetch-site': 'cross-site',
			'sec-fetch-mode': 'cors',
			origin: 'https://a.test',
			accept: '*/*',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'OPTIONS',
			preflight: true,
			cache: 'reload',
		},
	);
	const preNames = preOut.map(([k]) => k);
	assert.ok(
		preNames.indexOf('Sec-Fetch-Mode') < preNames.indexOf('Sec-Fetch-Site'),
	);
	assert.equal(preNames.includes('Cache-Control'), false);

	const reloadOut = chromeOrderedHeaders(new Headers(), {
		navigation: false,
		destination: 'empty',
		mode: 'cors',
		method: 'GET',
		cache: 'reload',
	});
	const reloadMap = new Map(reloadOut);
	assert.equal(reloadMap.get('Cache-Control'), 'no-cache');
	assert.equal(reloadMap.get('Pragma'), 'no-cache');
});
