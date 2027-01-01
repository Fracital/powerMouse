import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCors() {
	const entry = path.resolve('src/server/cors.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('unsafeHeaderNames enforces safelisted values, unsafe bytes, ignore callback, and 1024B cap', async () => {
	const { unsafeHeaderNames, needsPreflight } = await loadCors();
	const none = () => false;

	// Safelisted headers require no preflight
	const safe = new Headers({
		accept: 'text/plain',
		'accept-language': 'en-US,en;q=0.9',
		'content-language': 'en',
		'content-type': 'Text/Plain; charset=utf-8',
		range: 'bytes=0-100',
	});
	assert.deepEqual(unsafeHeaderNames(safe, none), []);
	assert.equal(needsPreflight('GET', []), false);
	assert.equal(needsPreflight('POST', []), false);
	assert.equal(needsPreflight('HEAD', []), false);
	assert.equal(needsPreflight('PUT', []), true);

	// Unsafe bytes, non-simple content-type, bad range, and custom header
	const mixed = new Headers({
		accept: 'text/html (bad)',
		'content-type': 'application/json',
		range: 'bytes=-50',
		'x-z': '1',
		'x-a': '2',
	});
	assert.deepEqual(unsafeHeaderNames(mixed, none), [
		'accept',
		'content-type',
		'range',
		'x-a',
		'x-z',
	]);
	// ignore callback excludes proxy-added headers
	assert.deepEqual(
		unsafeHeaderNames(mixed, (name) => name.startsWith('x-')),
		['accept', 'content-type', 'range'],
	);

	// Combined safelisted length > 1024 promotes all safelisted headers to unsafe
	const many = new Headers();
	// 9 * 120 = 1080 > 1024, each <= 128 individually
	many.set('accept', 'a'.repeat(120));
	many.set('accept-language', 'a'.repeat(120));
	many.set('content-language', 'a'.repeat(120));
	many.set('range', 'bytes=' + '0'.repeat(110) + '-');
	many.set('content-type', 'text/plain; a=' + 'a'.repeat(100));
	assert.deepEqual(unsafeHeaderNames(many, none), []);
	// Now push past 128 on one header -> unsafe
	many.set('accept', 'a'.repeat(129));
	assert.deepEqual(unsafeHeaderNames(many, none), ['accept']);
});

test('corsCheck and exposedHeaders enforce credential and wildcard rules', async () => {
	const { corsCheck, exposedHeaders } = await loadCors();
	const origin = 'https://app.example';

	assert.equal(corsCheck(new Headers(), origin, false), false);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			origin,
			false,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			origin,
			true,
		),
		false,
	);
	assert.equal(
		corsCheck(
			new Headers({
				'access-control-allow-origin': origin,
				'access-control-allow-credentials': 'true',
			}),
			origin,
			true,
		),
		true,
	);

	const raw = new Headers({
		'cache-control': 'no-cache',
		'x-secret': 'nope',
		'x-pub': 'ok',
		'set-cookie': 'a=1',
		'access-control-expose-headers': 'X-Pub, Set-Cookie',
	});
	const out = exposedHeaders(raw, false);
	assert.equal(out.get('cache-control'), 'no-cache');
	assert.equal(out.get('x-pub'), 'ok');
	assert.equal(out.get('x-secret'), null);
	assert.equal(out.get('set-cookie'), null);

	// Wildcard expose-headers works without credentials, never exposes Set-Cookie
	const rawWild = new Headers({
		'x-secret': 'yes',
		'set-cookie': 'a=1',
		'access-control-expose-headers': '*',
	});
	const outNoCred = exposedHeaders(rawWild, false);
	assert.equal(outNoCred.get('x-secret'), 'yes');
	assert.equal(outNoCred.get('set-cookie'), null);
	const outCred = exposedHeaders(rawWild, true);
	assert.equal(outCred.get('x-secret'), null);
});
