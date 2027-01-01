import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as hsts from './src/server/hsts.ts';
				export * as orb from './src/server/orb.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('hsts parses directives with 1-year cap, detects IP literals, and upgrades http/ws URLs', async () => {
	const { hsts } = await loadModules();

	assert.equal(hsts.parseHsts(null), null);
	assert.equal(hsts.parseHsts('max-age=10, max-age=20'), null);
	assert.equal(hsts.parseHsts('includeSubDomains=1'), null);
	assert.equal(hsts.parseHsts('max-age=abc'), null);
	assert.deepEqual(
		hsts.parseHsts('max-age="315360000"; includeSubDomains; preload'),
		{
			maxAge: 86400 * 365,
			includeSubDomains: true,
		},
	);
	assert.deepEqual(hsts.parseHsts('max-age=0'), {
		maxAge: 0,
		includeSubDomains: false,
	});

	assert.equal(hsts.ipLiteral('127.0.0.1'), true);
	assert.equal(hsts.ipLiteral('[::1]'), true);
	assert.equal(hsts.ipLiteral('example.com'), false);

	assert.equal(
		hsts.hstsURL(new URL('http://example.com:80/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hsts.hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hsts.hstsURL(new URL('ws://example.com:80/s')).href,
		'wss://example.com/s',
	);

	// noteHsts + hstsUpgrades handle subdomain matching and max-age=0 removal.
	await hsts.noteHsts(
		'p1',
		new URL('https://example.com/'),
		'max-age=3600; includeSubDomains',
	);
	assert.equal(await hsts.hstsUpgrades('p1', 'sub.example.com'), true);
	assert.equal(await hsts.hstsUpgrades('p2', 'sub.example.com'), false);
	await hsts.noteHsts('p1', new URL('https://example.com/'), 'max-age=0');
	assert.equal(await hsts.hstsUpgrades('p1', 'sub.example.com'), false);
});

test('orb classifies headers, sniffs media/HTML/XML/JSON/fetch-only, and replays peekBody', async () => {
	const { orb } = await loadModules();

	assert.equal(
		orb.orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orb.orbByHeaders(new Headers({ 'content-type': 'application/pdf' }), 200),
		'block',
	);
	assert.equal(
		orb.orbByHeaders(new Headers({ 'content-type': 'text/html' }), 206),
		'block',
	);
	assert.equal(
		orb.orbByHeaders(
			new Headers({
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orb.orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	// PNG magic is media; UTF-16 BOM is not MPEG audio.
	assert.equal(orb.orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0])), true);
	assert.equal(orb.orbMedia(new Uint8Array([0xff, 0xfe, 0x61, 0x00])), false);

	const enc = new TextEncoder();
	assert.equal(
		orb.orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!-- c --><html>'),
		),
		true,
	);
	assert.equal(
		orb.orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"key": 1}'),
		),
		true,
	);
	assert.equal(
		orb.orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode(")]}'\n[]"),
		),
		true,
	);

	// peekBody returns exact head bytes and replays the full stream.
	const data = enc.encode('0123456789abcdef');
	const src = new ReadableStream({
		start(c) {
			c.enqueue(data.subarray(0, 6));
			c.enqueue(data.subarray(6));
			c.close();
		},
	});
	const { head, body } = await orb.peekBody(src, 8);
	assert.equal(new TextDecoder().decode(head), '01234567');
	assert.equal(await new Response(body).text(), '0123456789abcdef');
});
