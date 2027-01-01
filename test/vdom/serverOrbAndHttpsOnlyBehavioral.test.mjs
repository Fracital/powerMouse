import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { orbByHeaders, orbMedia } from './src/server/orb.ts';
				export {
					httpsOnlyPage,
					httpsOnlyUpgradeOf,
					rememberHttpsOnlyUpgrade,
					takeHttpsOnlyOffer,
				} from './src/server/httpsOnly.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('orbByHeaders and orbMedia match E849 response and magic-byte rules', async () => {
	const { orbByHeaders, orbMedia } = await loadModules();

	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'image/svg+xml' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orbByHeaders(
			new Headers({
				'content-type': 'text/html',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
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
		orbByHeaders(new Headers({ 'content-type': 'text/plain' }), 200),
		'sniff',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	// PNG, JPEG magic bytes vs HTML bytes.
	assert.equal(
		orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
		true,
	);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), true);
	assert.equal(
		orbMedia(new TextEncoder().encode('<!doctype html><html>')),
		false,
	);
});

test('httpsOnly tracks upgrades (hash-stripped) and consumes one-time page tokens', async () => {
	const {
		httpsOnlyPage,
		httpsOnlyUpgradeOf,
		rememberHttpsOnlyUpgrade,
		takeHttpsOnlyOffer,
	} = await loadModules();

	rememberHttpsOnlyUpgrade(
		'https://example.test/path#frag',
		'http://example.test/path',
	);
	assert.equal(
		httpsOnlyUpgradeOf('https://example.test/path#other'),
		'http://example.test/path',
	);
	assert.equal(httpsOnlyUpgradeOf('https://other.test/path'), null);

	const resp = httpsOnlyPage(
		'http://insecure.example.test/page',
		'/stomp/http-route',
		'/stomp/https-only',
		'client-1',
	);
	assert.equal(resp.status, 200);
	const html = await resp.text();
	assert.ok(html.includes('insecure.example.test'));
	const match = /body: "([0-9a-f]{32})"/.exec(html);
	assert.ok(match, 'expected 32-hex-char one-time token in page script');
	const tok = match[1];
	assert.equal(takeHttpsOnlyOffer(tok), 'insecure.example.test');
	// Token is single-use.
	assert.equal(takeHttpsOnlyOffer(tok), null);
});
