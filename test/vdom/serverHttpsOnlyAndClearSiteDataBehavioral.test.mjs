import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function bundleModule(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('httpsOnly upgrade map strips hash, enforces 64-entry cap, and expires entries', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let now = 1000;
	const origNow = performance.now.bind(performance);
	performance.now = () => now;
	t.after(() => {
		performance.now = origNow;
	});

	const { rememberHttpsOnlyUpgrade, httpsOnlyUpgradeOf } = await bundleModule(
		'src/server/httpsOnly.ts',
	);

	assert.equal(httpsOnlyUpgradeOf('https://missing.example/'), null);

	rememberHttpsOnlyUpgrade(
		'https://site.example/page#section',
		'http://site.example/page',
	);
	assert.equal(
		httpsOnlyUpgradeOf('https://site.example/page#other'),
		'http://site.example/page',
	);

	// Fill past MOST (64) to verify oldest entry is evicted.
	for (let i = 0; i < 64; i++) {
		rememberHttpsOnlyUpgrade(
			`https://evict-${i}.example/`,
			`http://evict-${i}.example/`,
		);
	}
	assert.equal(httpsOnlyUpgradeOf('https://site.example/page'), null);
	assert.equal(
		httpsOnlyUpgradeOf('https://evict-63.example/'),
		'http://evict-63.example/',
	);

	// Advance past KEPT_MS (5 minutes).
	now += 5 * 60_000 + 1;
	assert.equal(httpsOnlyUpgradeOf('https://evict-63.example/'), null);
});

test('httpsOnlyPage emits one-time offer token, escapes script literals, and skips offer for invalid URL', async (t) => {
	let now = 2000;
	const origNow = performance.now.bind(performance);
	performance.now = () => now;
	t.after(() => {
		performance.now = origNow;
	});

	const { httpsOnlyPage, takeHttpsOnlyOffer } = await bundleModule(
		'src/server/httpsOnly.ts',
	);

	const res = httpsOnlyPage(
		'http://insecure.example/path?a=1',
		'/stomp/abc/http://insecure.example/path?a=1',
		'/stomp/abc/https-only',
		'client-1',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.match(html, /<strong>insecure\.example<\/strong>/);

	const m = html.match(/body: "([0-9a-f]{32})"/);
	assert.ok(m, 'expected 32-hex offer token in script literal');
	const tok = m[1];
	assert.equal(takeHttpsOnlyOffer(tok), 'insecure.example');
	// Single-use token: second call must return null.
	assert.equal(takeHttpsOnlyOffer(tok), null);
	assert.equal(takeHttpsOnlyOffer('nonexistent'), null);

	// Expired token returns null.
	const res2 = httpsOnlyPage(
		'http://expire.example/',
		'/stomp/abc/http://expire.example/',
		'/stomp/abc/https-only',
	);
	const html2 = await res2.text();
	const tok2 = html2.match(/body: "([0-9a-f]{32})"/)?.[1];
	assert.ok(tok2);
	now += 5 * 60_000 + 1;
	assert.equal(takeHttpsOnlyOffer(tok2), null);

	// Invalid `from` URL emits empty token and safe script literal escaping.
	const bad = httpsOnlyPage(
		'not-a-url</script>',
		'/stomp/abc/fallback',
		'/stomp/abc/https-only',
	);
	const badHtml = await bad.text();
	assert.match(badHtml, /\\u003c\/script\\u003e/);
	assert.match(badHtml, /body: ""/);
});

test('siteDataTypes parses quoted tokens only and ignores invalid items', async () => {
	const { siteDataTypes, legacyFileSystemCleared } = await bundleModule(
		'src/server/clearSiteData.ts',
	);

	assert.equal(siteDataTypes(null).size, 0);
	assert.equal(siteDataTypes('').size, 0);
	assert.deepEqual(
		[
			...siteDataTypes(
				' "cookies" , unquoted, "storage", "a"b", "*", \t"cache"\u00a0, "" ',
			),
		],
		['cookies', 'storage', '*', 'cache', ''],
	);

	// Unknown or non-string ids are safely ignored.
	assert.doesNotThrow(() => legacyFileSystemCleared(undefined));
	assert.doesNotThrow(() => legacyFileSystemCleared(123));
	assert.doesNotThrow(() => legacyFileSystemCleared('missing-id'));
});
