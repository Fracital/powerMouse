import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const hn = await esbuild.build({
		entryPoints: [path.resolve('src/server/hintNames.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const ho = await esbuild.build({
		entryPoints: [path.resolve('src/server/headerOrder.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const load = (code) =>
		import(
			'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
		);
	const [hintNames, headerOrder] = await Promise.all([
		load(hn.outputFiles[0].text),
		load(ho.outputFiles[0].text),
	]);
	return { ...hintNames, ...headerOrder };
}

test('parseAcceptCH handles empty, valid, params, trailing commas, and prototype keys', async () => {
	const { parseAcceptCH, isHintName, isSentByDefault, isEnabledForAll } =
		await loadModules();

	assert.deepEqual(Array.from(parseAcceptCH('')), []);
	assert.deepEqual(Array.from(parseAcceptCH('   ')), []);
	assert.equal(parseAcceptCH('Sec-CH-DPR, '), null);
	assert.deepEqual(
		Array.from(
			parseAcceptCH(
				'Sec-CH-DPR;q=1, sec-ch-viewport-width, constructor, toString, unknown-hint',
			),
		),
		['sec-ch-dpr', 'sec-ch-viewport-width'],
	);
	assert.equal(parseAcceptCH('__proto__'), null);
	assert.equal(isHintName('sec-ch-dpr'), true);
	assert.equal(isHintName('__proto__'), false);
	assert.equal(isSentByDefault('sec-ch-ua'), true);
	assert.equal(isSentByDefault('sec-ch-dpr'), false);
	assert.equal(isEnabledForAll('ch-ua'), true);
	assert.equal(isEnabledForAll('ch-dpr'), false);
});

test('chromePriority and chromeOrderedHeaders produce Chrome navigation and preflight order', async () => {
	const { chromePriority, chromeOrderedHeaders } = await loadModules();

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

	// Navigation orders hints -> upgrade-insecure-requests -> user-agent -> accept -> sec-fetch-* -> cookie -> priority
	const navHeaders = new Headers({
		cookie: 'a=1',
		accept: 'text/html',
		'user-agent': 'Mozilla/5.0',
		'sec-fetch-site': 'none',
		'sec-fetch-mode': 'navigate',
		'upgrade-insecure-requests': '1',
		'sec-ch-ua': '"Chromium";v="152"',
		priority: 'u=0, i',
	});
	const navOrder = chromeOrderedHeaders(navHeaders, {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'GET',
	}).map(([k]) => k);
	assert.ok(navOrder.indexOf('Sec-CH-UA') < navOrder.indexOf('User-Agent'));
	assert.ok(
		navOrder.indexOf('Upgrade-Insecure-Requests') <
			navOrder.indexOf('User-Agent'),
	);
	assert.ok(navOrder.indexOf('User-Agent') < navOrder.indexOf('Accept'));
	assert.ok(navOrder.indexOf('Accept') < navOrder.indexOf('Sec-Fetch-Site'));
	assert.ok(navOrder.indexOf('Cookie') < navOrder.indexOf('priority'));

	// Preflight puts Sec-Fetch-Mode before Sec-Fetch-Site
	const pfHeaders = new Headers({
		'sec-fetch-site': 'cross-site',
		'sec-fetch-mode': 'cors',
		'sec-fetch-dest': 'empty',
		accept: '*/*',
		'access-control-request-method': 'PUT',
		origin: 'https://app.test',
		'user-agent': 'Mozilla/5.0',
	});
	const pfOrder = chromeOrderedHeaders(pfHeaders, {
		navigation: false,
		destination: 'empty',
		mode: 'cors',
		method: 'OPTIONS',
		preflight: true,
	}).map(([k]) => k);
	assert.ok(
		pfOrder.indexOf('Sec-Fetch-Mode') < pfOrder.indexOf('Sec-Fetch-Site'),
	);
	assert.ok(
		pfOrder.indexOf('Accept') <
			pfOrder.indexOf('Access-Control-Request-Method'),
	);
});
