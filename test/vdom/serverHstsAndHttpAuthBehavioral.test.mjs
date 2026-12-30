import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-hsts-httpauth-entry.mjs`;
const bundle = `${outDir}server-hsts-httpauth.mjs`;

writeFileSync(
	entry,
	`export { parseHsts, ipLiteral, hstsURL, useHstsRemote, hstsUpgrades, noteHsts, forgetHstsOfSite } from ${JSON.stringify(`${root}src/server/hsts.ts`)};
export { requestIdentity, authorizationAhead, authenticate, refused, forgetAuthorizations } from ${JSON.stringify(`${root}src/server/httpAuth.ts`)};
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
	parseHsts,
	ipLiteral,
	hstsURL,
	useHstsRemote,
	hstsUpgrades,
	noteHsts,
	forgetHstsOfSite,
	requestIdentity,
	authorizationAhead,
	authenticate,
	refused,
	forgetAuthorizations,
} = await import(pathToFileURL(bundle).href);

test('hsts parses directives, detects IP literals, upgrades URLs, and tracks per-partition hosts', async () => {
	assert.equal(parseHsts(null), null);
	assert.deepEqual(parseHsts('max-age=600; includeSubDomains; extra=1'), {
		maxAge: 600,
		includeSubDomains: true,
	});
	assert.deepEqual(parseHsts('max-age="999999999"'), {
		maxAge: 86400 * 365,
		includeSubDomains: false,
	});
	assert.equal(parseHsts('max-age=1; max-age=2'), null);
	assert.equal(parseHsts('max-age=abc'), null);
	assert.equal(parseHsts('includeSubDomains=true'), null);

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);

	assert.equal(
		hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com:80/s')).href,
		'wss://example.com/s',
	);

	const map = new Map();
	useHstsRemote({
		get: async (_store, key) => map.get(key),
		put: async (_store, value, key) => {
			map.set(key, value);
		},
		delete: async (_store, key) => {
			map.delete(key);
		},
		getAll: async () => [...map.values()],
		clear: async () => map.clear(),
	});

	await noteHsts(
		'p1',
		new URL('https://example.com/'),
		'max-age=3600; includeSubDomains',
	);
	assert.equal(await hstsUpgrades('p1', 'sub.example.com'), true);
	assert.equal(await hstsUpgrades('p2', 'sub.example.com'), false);
	await noteHsts('p1', new URL('http://plain.example/'), 'max-age=3600');
	assert.equal(await hstsUpgrades('p1', 'plain.example'), false);

	await forgetHstsOfSite('example.com', (h) =>
		h.split('.').slice(-2).join('.'),
	);
	assert.equal(await hstsUpgrades('p1', 'example.com'), false);
});

test('httpAuth handles requestIdentity, Basic caching, Digest SHA-256 stale retry, and clearing', async () => {
	const url = new URL('https://auth.example/dir/secret');
	assert.deepEqual(
		requestIdentity('ada%20l:pw%3A1 http://auth.example/dir/secret', url),
		{ user: 'ada l', password: 'pw:1' },
	);
	assert.equal(
		requestIdentity('ada:pw https://other.example/dir/secret', url),
		null,
	);

	// Basic challenge answered and cached for directory
	const sentAuth = [];
	const basicRes = await authenticate(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		url,
		'GET',
		null,
		{ user: 'u', password: 'p' },
		async (auth) => {
			sentAuth.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(basicRes.status, 200);
	assert.equal(sentAuth[0], `Basic ${btoa('u:p')}`);
	assert.equal(
		authorizationAhead(new URL('https://auth.example/dir/other'), 'GET')
			?.authorization,
		`Basic ${btoa('u:p')}`,
	);
	assert.equal(
		authorizationAhead(new URL('https://auth.example/other/page'), 'GET'),
		null,
	);

	// refused forgets realm entry
	refused(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		url,
	);
	assert.equal(authorizationAhead(url, 'GET'), null);

	// Digest SHA-256 with stale=true retries with new nonce
	const digestAuths = [];
	const dUrl = new URL('https://digest.example/api/data');
	const digestRes = await authenticate(
		{
			status: 401,
			headers: new Headers({
				'www-authenticate':
					'Digest realm="R", nonce="n1", algorithm=SHA-256, qop="auth"',
			}),
		},
		dUrl,
		'GET',
		null,
		{ user: 'bob', password: 'secret' },
		async (auth) => {
			digestAuths.push(auth);
			if (digestAuths.length === 1) {
				return {
					status: 401,
					headers: new Headers({
						'www-authenticate':
							'Digest realm="R", nonce="n2", algorithm=SHA-256, qop="auth", stale=true',
					}),
				};
			}
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(digestRes.status, 200);
	assert.equal(digestAuths.length, 2);
	assert.ok(digestAuths[0].includes('nonce="n1"'));
	assert.ok(digestAuths[1].includes('nonce="n2"'));
	assert.ok(digestAuths[1].includes('algorithm=SHA-256'));

	forgetAuthorizations((host) => host === 'digest.example');
	assert.equal(authorizationAhead(dUrl, 'GET'), null);
});
