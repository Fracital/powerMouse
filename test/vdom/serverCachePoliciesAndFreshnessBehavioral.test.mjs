import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const cacheMod = await loadTsModule('src/server/cache.ts');
const cspMod = await loadTsModule('src/server/contentPolicies.ts');

test('cache parseCacheControl, freshnessLifetime, validators, sameVersion, and clearsCache', () => {
	const cc = cacheMod.parseCacheControl(
		'Public, Max-Age="300", stale-while-revalidate=60, no-transform',
	);
	assert.equal(cc.get('public'), '');
	assert.equal(cc.get('max-age'), '300');
	assert.equal(cc.get('stale-while-revalidate'), '60');
	assert.equal(cc.get('no-transform'), '');

	assert.equal(
		cacheMod.alwaysRevalidated(
			new Headers({ 'cache-control': 'no-cache, max-age=300' }),
		),
		true,
	);
	assert.equal(
		cacheMod.alwaysRevalidated(new Headers({ pragma: 'no-cache' })),
		true,
	);
	assert.equal(
		cacheMod.alwaysRevalidated(
			new Headers({ 'cache-control': 'public, max-age=0' }),
		),
		false,
	);
	assert.equal(
		cacheMod.alwaysRevalidated(
			new Headers({ 'cache-control': 'public, max-age=60' }),
		),
		false,
	);

	assert.equal(
		cacheMod.hasValidator(200, new Headers({ etag: '"abc"' })),
		true,
	);
	assert.equal(cacheMod.hasValidator(200, new Headers()), false);

	const now = 1_700_000_000_000;
	const lifeMaxAge = cacheMod.freshnessLifetime(
		new Headers({ 'cache-control': 'max-age=120' }),
	);
	assert.equal(lifeMaxAge, 120);

	const lifeExpires = cacheMod.freshnessLifetime(
		new Headers({
			date: new Date(now).toUTCString(),
			expires: new Date(now + 45_000).toUTCString(),
		}),
	);
	assert.equal(lifeExpires, 45);

	assert.equal(
		cacheMod.credentialsKey(new Headers()),
		cacheMod.credentialsKey(new Headers({ accept: '*/*' })),
	);
	assert.notEqual(
		cacheMod.credentialsKey(new Headers({ authorization: 'Bearer a' })),
		cacheMod.credentialsKey(new Headers({ authorization: 'Bearer b' })),
	);

	assert.equal(
		cacheMod.sameVersion(
			new Headers({ etag: '"v1"' }),
			new Headers({ etag: '"v1"' }),
		),
		true,
	);
	assert.equal(
		cacheMod.sameVersion(
			new Headers({ etag: 'W/"v1"' }),
			new Headers({ etag: '"v1"' }),
		),
		false,
	);

	assert.equal(cacheMod.clearsCache('"cache"'), true);
	assert.equal(cacheMod.clearsCache('"*"'), true);
	assert.equal(cacheMod.clearsCache('"cookies"'), false);
	assert.equal(cacheMod.clearsCache(null), false);

	assert.equal(cacheMod.isMemoryDestination('script'), true);
	assert.equal(cacheMod.isMemoryDestination('document'), false);
});

test('cache byteRange slices valid subranges and preserves empty/full bounds', async () => {
	const data = new TextEncoder().encode('0123456789');
	const full = new Response(data, {
		status: 200,
		headers: { 'content-type': 'text/plain', 'accept-ranges': 'bytes' },
	});
	const part = await cacheMod.byteRange(full, 'bytes=2-5');
	assert.equal(part.status, 206);
	assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
	assert.equal(await part.text(), '2345');

	const unsat = await cacheMod.byteRange(
		new Response(data, { status: 200 }),
		'bytes=20-25',
	);
	assert.equal(unsat, null);
});

test('contentPolicies parses response/meta CSP, directiveOf, and embeddingVerdict', () => {
	assert.equal(cspMod.directiveOf('script'), 'script-src-elem');
	assert.equal(cspMod.directiveOf('image'), 'img-src');

	const policies = cspMod.responsePolicies(
		new Headers({
			'content-security-policy': "default-src 'self'; script-src 'none'",
		}),
	);
	assert.equal(policies.length, 1);
	assert.equal(policies[0].disposition, 'enforce');

	const fromMeta = cspMod.metaPolicies(
		'<html><head><meta http-equiv="Content-Security-Policy" content="img-src \'none\'"></head><body><meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></body></html>',
	);
	assert.equal(fromMeta.length, 1);

	const dests = cspMod.integrityPolicyDestinations(
		'blocked-destinations=(script style)',
	);
	assert.deepEqual(dests, ['script']);

	assert.equal(
		cspMod.embeddingVerdict(
			new Headers({ 'allow-csp-from': '*' }),
			"img-src 'none'",
			'https://parent.example',
		),
		'apply',
	);
	assert.equal(
		cspMod.embeddingVerdict(
			new Headers({ 'content-security-policy': "img-src 'none'" }),
			"img-src 'self'",
			'https://parent.example',
		),
		'accept',
	);
	assert.equal(
		cspMod.embeddingVerdict(
			new Headers(),
			"img-src 'none'",
			'https://parent.example',
		),
		'refuse',
	);
});
