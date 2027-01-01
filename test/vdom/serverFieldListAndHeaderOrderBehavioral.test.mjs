import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { fieldList } from './src/server/fieldList.ts';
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
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('fieldList materializes lowercased sorted Headers entries as an array', async () => {
	const { fieldList } = await loadModules();
	const h = new Headers();
	h.append('X-Beta', '2');
	h.append('Accept', 'text/html');
	h.append('X-Beta', '3');
	assert.deepEqual(fieldList(h), [
		['accept', 'text/html'],
		['x-beta', '2, 3'],
	]);
	assert.deepEqual(fieldList(new Headers()), []);
});

test('headerOrder computes Chrome priority, queue urgency, navigation/preflight/subresource order', async () => {
	const {
		CHROME_ACCEPT_ENCODING,
		chromePriority,
		queueUrgency,
		chromeOrderedHeaders,
	} = await loadModules();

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
		queueUrgency({
			navigation: false,
			destination: 'script',
			mode: 'no-cors',
			method: 'GET',
		}),
		2,
	);

	// Navigation POST adds cache-control: max-age=0, accept-encoding, priority, and keeps custom headers.
	const nav = chromeOrderedHeaders(
		new Headers({
			'user-agent': 'UA',
			accept: 'text/html',
			'x-custom-foo': 'bar',
		}),
		{
			navigation: true,
			destination: 'document',
			mode: 'navigate',
			method: 'POST',
		},
	);
	const navNames = nav.map(([k]) => k);
	assert.equal(navNames[0], 'Cache-Control');
	assert.equal(nav[0][1], 'max-age=0');
	assert.ok(navNames.includes('X-Custom-Foo'));
	assert.ok(
		nav.some(
			([k, v]) => k === 'Accept-Encoding' && v === CHROME_ACCEPT_ENCODING,
		),
	);
	assert.ok(nav.some(([k, v]) => k === 'priority' && v === 'u=0, i'));

	// Preflight puts Sec-Fetch-Mode before Sec-Fetch-Site and adds no Cache-Control.
	const pre = chromeOrderedHeaders(
		new Headers({
			'sec-fetch-site': 'cross-site',
			'sec-fetch-mode': 'cors',
			'sec-fetch-dest': 'empty',
			origin: 'https://a.test',
		}),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'OPTIONS',
			preflight: true,
		},
	);
	const preNames = pre.map(([k]) => k);
	assert.ok(
		preNames.indexOf('Sec-Fetch-Mode') < preNames.indexOf('Sec-Fetch-Site'),
	);
	assert.equal(preNames.includes('Cache-Control'), false);
});
