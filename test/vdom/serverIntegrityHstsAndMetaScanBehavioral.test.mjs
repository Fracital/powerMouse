import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('integrityHolds follows SRI strongest-algorithm-wins rules', async () => {
	const { integrityHolds } = await loadModule('src/server/integrity.ts');
	const bytes = new TextEncoder().encode('hello world');
	const toB64Url = (algo) => createHash(algo).update(bytes).digest('base64url');
	const sha256 = toB64Url('sha256');
	const sha384 = toB64Url('sha384');

	assert.equal(await integrityHolds(bytes, ''), true);
	assert.equal(await integrityHolds(bytes, 'invalid-mark'), true);
	assert.equal(await integrityHolds(bytes, `256-${sha256}`), true);
	assert.equal(await integrityHolds(bytes, '256-AAAA'), false);
	// Strongest algorithm (384) wins even when a valid 256 digest is present.
	assert.equal(await integrityHolds(bytes, `256-${sha256}.384-AAAA`), false);
	assert.equal(await integrityHolds(bytes, `256-AAAA.384-${sha384}`), true);
});

test('hsts helpers parse directives, detect IP literals, and upgrade URLs', async () => {
	const { parseHsts, ipLiteral, hstsURL } =
		await loadModule('src/server/hsts.ts');

	assert.equal(parseHsts(null), null);
	assert.deepEqual(parseHsts('max-age=3600; includeSubDomains'), {
		maxAge: 3600,
		includeSubDomains: true,
	});
	// Capped at 1 year (31536000s).
	assert.deepEqual(parseHsts('max-age="999999999"'), {
		maxAge: 31536000,
		includeSubDomains: false,
	});
	assert.deepEqual(parseHsts('max-age=0; preload'), {
		maxAge: 0,
		includeSubDomains: false,
	});
	// Duplicate max-age or invalid value rejects the whole header.
	assert.equal(parseHsts('max-age=60; max-age=120'), null);
	assert.equal(parseHsts('max-age=abc'), null);
	assert.equal(parseHsts('includeSubDomains=true'), null);

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);

	assert.equal(
		hstsURL(new URL('http://example.com/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com/s')).href,
		'wss://example.com/s',
	);
});

test('metaScan collects real meta tags while skipping comments and raw text elements', async () => {
	const { collectMetaTags, metaAttr } = await loadModule(
		'src/server/metaScan.ts',
	);
	const html =
		'<!-- <meta name="commented"> -->' +
		'<script>const x = "<meta name=\\"script\\">";</script>' +
		'<style>/* <meta name="style"> */</style>' +
		'<textarea><meta name="ta"></textarea>' +
		'<META HTTP-EQUIV="Refresh" CONTENT=\'5; url="/next"\'>' +
		'<div data-x="<meta name=attr>"></div>' +
		'<meta name="charset" content="utf-8">';

	const tags = collectMetaTags(html);
	assert.equal(tags.length, 2);
	assert.equal(metaAttr(tags[0], 'http-equiv'), 'Refresh');
	assert.equal(metaAttr(tags[0], 'content'), '5; url="/next"');
	assert.equal(metaAttr(tags[1], 'name'), 'charset');
	assert.equal(metaAttr(tags[1], 'content'), 'utf-8');
	assert.equal(metaAttr(tags[1], 'missing'), null);
});
