import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-filter-httpsonly-entry.mjs`;
const bundle = `${outDir}server-filter-httpsonly.mjs`;

writeFileSync(
	entry,
	`export { locationURL, filterNativeRequestHeaders, filterResponseHeaders, REDIRECT_STATUSES, browserBytes } from ${JSON.stringify(`${root}src/server/filterHeaders.ts`)};
export { HTTPS_ONLY_ROUTE, rememberHttpsOnlyUpgrade, httpsOnlyUpgradeOf, takeHttpsOnlyOffer, httpsOnlyPage } from ${JSON.stringify(`${root}src/server/httpsOnly.ts`)};
export { default as StompURL } from ${JSON.stringify(`${root}src/StompURL.ts`)};
export { default as GenericCodec } from ${JSON.stringify(`${root}src/Codecs.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	locationURL,
	filterNativeRequestHeaders,
	filterResponseHeaders,
	REDIRECT_STATUSES,
	browserBytes,
	HTTPS_ONLY_ROUTE,
	rememberHttpsOnlyUpgrade,
	httpsOnlyUpgradeOf,
	takeHttpsOnlyOffer,
	httpsOnlyPage,
	StompURL,
	GenericCodec,
} = await import(pathToFileURL(bundle).href);

test('filterHeaders strips binding headers, rewrites redirect Location, collapses Content-Type, and handles bytes', () => {
	assert.deepEqual(REDIRECT_STATUSES, [301, 302, 303, 307, 308]);
	assert.equal(
		locationURL('/next', new URL('https://example.com/a'))?.href,
		'https://example.com/next',
	);
	assert.ok(
		locationURL('/\u00e9', new URL('https://example.com/'))?.href.includes(
			'%E9',
		),
	);

	const req = new Headers({ 'x-test': '1' });
	const reqOut = filterNativeRequestHeaders(req, {}, (_orig, out) => {
		out.set('x-added', '2');
	});
	assert.equal(reqOut.get('x-added'), '2');

	const base = new StompURL(
		new URL('https://example.com/page'),
		new GenericCodec(),
		'/stomp/1/',
	);
	const res = new Headers([
		['content-security-policy', "default-src 'none'"],
		['set-cookie', 'a=1'],
		['strict-transport-security', 'max-age=100'],
		[
			'content-type',
			'application/octet-stream, text/javascript; charset=utf-8',
		],
		['location', '/dest'],
		['x-keep', 'ok'],
	]);
	const filtered = filterResponseHeaders(
		res,
		302,
		base,
		(target) => `/stomp/1/html/${target.url.href}`,
	);
	assert.equal(filtered.get('content-security-policy'), null);
	assert.equal(filtered.get('set-cookie'), null);
	assert.equal(filtered.get('strict-transport-security'), null);
	assert.equal(filtered.get('x-keep'), 'ok');
	assert.equal(filtered.get('content-type'), 'text/javascript; charset=utf-8');
	assert.equal(
		filtered.get('location'),
		'/stomp/1/html/https://example.com/dest',
	);

	// 200 status does not rewrite Location
	const okRes = filterResponseHeaders(
		new Headers({ location: '/raw' }),
		200,
		base,
		(target) => `/proxied/${target.href}`,
	);
	assert.equal(okRes.get('location'), '/raw');

	const dispHeaders = new Headers({
		'content-disposition': 'attachment',
		'x-non-ascii': 'caf\u00e9',
	});
	browserBytes(dispHeaders, new URL('https://example.com/file.bin'), true);
	assert.ok(
		dispHeaders
			.get('content-disposition')
			?.includes("filename*=UTF-8''file.bin"),
	);
	assert.ok(dispHeaders.get('server-timing')?.includes('x-non-ascii:'));
});

test('httpsOnly remembers upgrades and issues single-use proceed token in interstitial page', async () => {
	assert.equal(HTTPS_ONLY_ROUTE, 'https-only');
	assert.equal(httpsOnlyUpgradeOf('https://host.example/stomp/1/html/a'), null);
	rememberHttpsOnlyUpgrade(
		'https://host.example/stomp/1/html/a#frag',
		'http://plain.example/page',
	);
	assert.equal(
		httpsOnlyUpgradeOf('https://host.example/stomp/1/html/a#other'),
		'http://plain.example/page',
	);

	const res = httpsOnlyPage(
		'http://plain.example/page',
		'/stomp/1/html/http://plain.example/page',
		'/stomp/1/https-only',
		'client-1',
	);
	assert.equal(res.status, 200);
	const html = await res.text();
	assert.ok(html.includes('plain.example'));
	const match = /body:\s*"([0-9a-f]{32})"/.exec(html);
	assert.ok(match);
	assert.equal(takeHttpsOnlyOffer(match[1]), 'plain.example');
	assert.equal(takeHttpsOnlyOffer(match[1]), null);
});
