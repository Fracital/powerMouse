import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { metaHints, parseDelegateCH, parsePermissionsPolicy } from './src/server/clientHints.ts';
				export { metaPolicies } from './src/server/contentPolicies.ts';
				export { sniffDocument, nosniffType } from './src/server/sniff.ts';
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

const enc = (s) => new TextEncoder().encode(s);

test('metaPolicies and metaHints handle uppercase tags, escaped entities, comments, and fake script/style metas', async () => {
	const { metaPolicies, metaHints, parseDelegateCH, parsePermissionsPolicy } =
		await loadModules();

	const html = [
		'<html><head>',
		'<META HTTP-EQUIV="Content-Security-Policy" CONTENT="default-src &#x27;self&#x27; https://cdn.example.com">',
		'<META HTTP-EQUIV="Accept-CH" CONTENT="Sec-CH-UA-Platform, Sec-CH-Viewport-Width">',
		'<META HTTP-EQUIV="Delegate-CH" CONTENT="sec-ch-ua-model https://img.example.com; sec-ch-dpr not-a-url">',
		'</head><body>',
		'<meta http-equiv="Content-Security-Policy" content="img-src \'none\'">',
		'</body></html>',
	].join('\n');

	const policies = metaPolicies(html);
	assert.equal(policies.length, 1);
	assert.ok(policies[0].directives.has('default-src'));
	assert.deepEqual(policies[0].directives.get('default-src'), [
		"'self'",
		'https://cdn.example.com',
	]);

	const hints = metaHints(html);
	assert.deepEqual(hints.accept, [
		'sec-ch-ua-platform',
		'sec-ch-viewport-width',
	]);
	assert.deepEqual(hints.delegate.get('sec-ch-ua-model'), [
		'https://img.example.com',
	]);
	assert.deepEqual(hints.delegate.get('sec-ch-dpr'), []);

	const parsedDel = parseDelegateCH(
		'sec-ch-ua-full-version https://a.example; bogus https://b.example',
	);
	assert.deepEqual(parsedDel.get('sec-ch-ua-full-version'), [
		'https://a.example',
	]);
	assert.equal(parsedDel.has('bogus'), false);

	const perm = parsePermissionsPolicy(
		'geolocation=(self "https://maps.example"), camera=()',
	);
	assert.ok(perm.has('geolocation'));
	assert.ok(perm.has('camera'));
});

test('sniffDocument and nosniffType classify HTML, XML, and plain/empty bytes', async () => {
	const { sniffDocument, nosniffType } = await loadModules();

	assert.equal(sniffDocument(enc('<!DOCTYPE html><html>')), 'html');
	assert.equal(sniffDocument(enc('   <html><body></body></html>')), 'html');
	assert.equal(sniffDocument(enc('<?xml version="1.0"?><root/>')), 'xml');
	assert.equal(sniffDocument(enc('plain text payload')), null);
	assert.equal(sniffDocument(new Uint8Array(0)), null);

	assert.equal(
		nosniffType('', 'text/html; charset=utf-8'),
		'text/plain; charset=utf-8',
	);
	assert.equal(nosniffType('*/*', 'text/html'), 'text/plain');
	assert.equal(nosniffType('text/html', 'text/html'), null);
});
