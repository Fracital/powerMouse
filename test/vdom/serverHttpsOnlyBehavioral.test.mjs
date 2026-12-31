import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					HTTPS_ONLY_ROUTE,
					rememberHttpsOnlyUpgrade,
					httpsOnlyUpgradeOf,
					takeHttpsOnlyOffer,
					httpsOnlyPage,
				} from './src/server/httpsOnly.ts';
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

test('rememberHttpsOnlyUpgrade strips fragments and expires stale entries', async () => {
	const origNow = performance.now.bind(performance);
	let fakeNow = 1000;
	performance.now = () => fakeNow;
	try {
		const { rememberHttpsOnlyUpgrade, httpsOnlyUpgradeOf } = await loadModule();
		assert.equal(httpsOnlyUpgradeOf('https://proxy.test/stomp/x'), null);

		rememberHttpsOnlyUpgrade(
			'https://proxy.test/stomp/s1#frag',
			'http://plain.example/page',
		);
		assert.equal(
			httpsOnlyUpgradeOf('https://proxy.test/stomp/s1#other'),
			'http://plain.example/page',
		);

		fakeNow += 5 * 60_000 + 1;
		assert.equal(httpsOnlyUpgradeOf('https://proxy.test/stomp/s1'), null);
	} finally {
		performance.now = origNow;
	}
});

test('httpsOnlyPage emits no-store HTML with one-time offer token consumed by takeHttpsOnlyOffer', async () => {
	const { HTTPS_ONLY_ROUTE, httpsOnlyPage, takeHttpsOnlyOffer } =
		await loadModule();
	assert.equal(HTTPS_ONLY_ROUTE, 'https-only');
	assert.equal(takeHttpsOnlyOffer('missing-token'), null);

	const resp = httpsOnlyPage(
		'http://plain.example/login',
		'https://proxy.test/stomp/k1/http://plain.example/login',
		'/stomp/k1/',
		false,
	);
	assert.equal(resp.status, 200);
	assert.equal(resp.headers.get('cache-control'), 'no-store');
	assert.match(resp.headers.get('content-type') ?? '', /^text\/html/i);

	const html = await resp.text();
	assert.match(html, /Connection is not secure/);
	assert.match(html, /plain\.example/);
	const m = /token=([0-9a-f]{32})|"([0-9a-f]{32})"/.exec(html);
	assert.ok(m, 'expected 32-hex one-time token in interstitial HTML');
	const token = m[1] || m[2];
	assert.equal(takeHttpsOnlyOffer(token), 'plain.example');
	assert.equal(takeHttpsOnlyOffer(token), null);
});
