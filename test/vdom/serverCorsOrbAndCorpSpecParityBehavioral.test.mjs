import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadMod(relPath) {
	const result = await esbuild.build({
		entryPoints: [path.join(ROOT, relPath)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('cors.ts enforces Fetch spec edge cases (CORP case-insensitive, creds, expose, TAO, preflight)', async () => {
	const {
		corsCheck,
		corpBlocks,
		exposedHeaders,
		needsPreflight,
		preflightAllows,
		preflightCached,
		timingAllowed,
		unsafeHeaderNames,
	} = await loadMod('src/server/cors.ts');

	// CORP header value matching is ASCII case-insensitive per Fetch spec
	const corpSameOrigin = new Headers({
		'cross-origin-resource-policy': 'Same-Origin',
	});
	const corpSameSite = new Headers({
		'cross-origin-resource-policy': 'SAME-SITE',
	});
	const target = new URL('https://api.example.com/data');
	assert.equal(
		corpBlocks(corpSameOrigin, 'https://other.example.com', target, false),
		true,
	);
	assert.equal(
		corpBlocks(corpSameOrigin, 'https://api.example.com', target, true),
		false,
	);
	assert.equal(
		corpBlocks(corpSameSite, 'http://sub.example.com', target, true),
		true,
	);
	assert.equal(
		corpBlocks(corpSameSite, 'https://sub.example.com', target, true),
		false,
	);
	assert.equal(corpBlocks(corpSameSite, 'null', target, true), true);

	// corsCheck rejects * with credentials
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.test',
			false,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.test',
			true,
		),
		false,
	);
	assert.equal(
		corsCheck(
			new Headers({
				'access-control-allow-origin': 'https://a.test',
				'access-control-allow-credentials': 'true',
			}),
			'https://a.test',
			true,
		),
		true,
	);

	// exposedHeaders never exposes set-cookie even with *
	const raw = new Headers([
		['x-custom', '1'],
		['set-cookie', 'a=b'],
		['access-control-expose-headers', '*'],
	]);
	const expNoCreds = exposedHeaders(raw, false);
	assert.equal(expNoCreds.get('x-custom'), '1');
	assert.equal(expNoCreds.get('set-cookie'), null);
	const expCreds = exposedHeaders(raw, true);
	assert.equal(expCreds.get('x-custom'), null);

	// timingAllowed matches comma-separated list and *
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://x.test, https://y.test' }),
			'https://y.test',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://x.test' }),
			'https://y.test',
		),
		false,
	);

	// unsafeHeaderNames + preflightAllows + preflightCached
	const reqHeaders = new Headers({
		'content-type': 'text/plain; charset=utf-8',
		'x-token': 'abc',
	});
	const unsafe = unsafeHeaderNames(reqHeaders, () => false);
	assert.deepEqual(unsafe, ['x-token']);
	assert.equal(needsPreflight('GET', unsafe), true);
	assert.equal(needsPreflight('GET', []), false);

	const pfRes = {
		status: 204,
		headers: new Headers({
			'access-control-allow-origin': 'https://app.test',
			'access-control-allow-methods': 'PUT',
			'access-control-allow-headers': 'x-token',
			'access-control-max-age': '60',
		}),
	};
	assert.equal(
		preflightAllows(
			pfRes,
			'https://app.test',
			'https://api.test/x',
			false,
			'PUT',
			['x-token'],
		),
		true,
	);
	assert.equal(
		preflightCached('https://app.test', 'https://api.test/x', false, 'PUT', [
			'x-token',
		]),
		true,
	);
});

test('orb.ts handles header/media/sniff edge cases accurately', async () => {
	const { orbByHeaders, orbMedia, orbSniff } =
		await loadMod('src/server/orb.ts');

	// orbByHeaders
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	// orbMedia magic bytes + short buffer safety
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x3c, 0x00])), false);
	assert.equal(
		orbMedia(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])),
		true,
	);
	assert.equal(orbMedia(new Uint8Array([0x01, 0x02, 0x03])), false);

	// orbSniff HTML/XML/JSON/XSSI vs JS
	const enc = new TextEncoder();
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('  <!DOCTYPE html><html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode(')]}\'\n{"a":1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('var x = 1;'),
		),
		false,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/xml' }),
			200,
			enc.encode('<?xml version="1.0"?><r/>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/plain' }),
			200,
			enc.encode('<!-- c --><div>hi</div>'),
		),
		true,
	);
});
