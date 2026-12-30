import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-orb-headerorder-entry.mjs`;
const bundle = `${outDir}server-orb-headerorder.mjs`;

writeFileSync(
	entry,
	`export { orbByHeaders, orbMedia, orbSniff, peekBody, ORB_SNIFF_BYTES } from ${JSON.stringify(`${root}src/server/orb.ts`)};
export { CHROME_ACCEPT_ENCODING, chromePriority, queueUrgency, chromeOrderedHeaders } from ${JSON.stringify(`${root}src/server/headerOrder.ts`)};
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
	orbByHeaders,
	orbMedia,
	orbSniff,
	peekBody,
	ORB_SNIFF_BYTES,
	CHROME_ACCEPT_ENCODING,
	chromePriority,
	queueUrgency,
	chromeOrderedHeaders,
} = await import(pathToFileURL(bundle).href);

test('orb classifies headers, media magic bytes, sniffed content, and peekBody preserves stream', async () => {
	assert.equal(ORB_SNIFF_BYTES, 1024);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/javascript' }), 200),
		'allow',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/css' }), 200),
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
				'content-type': 'text/plain',
				'x-content-type-options': 'nosniff',
			}),
			200,
		),
		'block',
	);
	assert.equal(
		orbByHeaders(new Headers({ 'content-type': 'text/html' }), 200),
		'sniff',
	);

	// PNG magic, MP3/UTF-16 BOM distinction
	assert.equal(orbMedia(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), true);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfe, 0x00, 0x00])), false);
	assert.equal(orbMedia(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), true);
	assert.equal(orbMedia(new Uint8Array([0x00])), false);

	const enc = new TextEncoder();
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			200,
			enc.encode('<!-- c --><!DOCTYPE html>'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/json' }),
			200,
			enc.encode('{"a": 1}'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'application/octet-stream' }),
			200,
			enc.encode(")]}'\n{}"),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'text/html' }),
			404,
			enc.encode('not html'),
		),
		true,
	);
	assert.equal(
		orbSniff(
			new Headers({ 'content-type': 'image/png' }),
			200,
			new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
		),
		false,
	);

	const peeked = await peekBody(new Response('hello world').body, 5);
	assert.equal(new TextDecoder().decode(peeked.head), 'hello');
	assert.equal(await new Response(peeked.body).text(), 'hello world');
});

test('headerOrder computes priorities, urgencies, and orders navigation/preflight/subresource headers', () => {
	assert.equal(CHROME_ACCEPT_ENCODING, 'gzip, deflate, br, zstd');
	const navShape = {
		navigation: true,
		destination: 'document',
		mode: 'navigate',
		method: 'POST',
	};
	assert.equal(chromePriority(navShape), 'u=0, i');
	assert.equal(queueUrgency(navShape), 0);
	assert.equal(
		chromePriority({
			navigation: false,
			destination: 'script',
			mode: 'no-cors',
			method: 'GET',
		}),
		null,
	);
	assert.equal(
		queueUrgency({
			navigation: false,
			destination: 'script',
			mode: 'no-cors',
			method: 'GET',
		}),
		2,
	);

	const navHeaders = chromeOrderedHeaders(
		new Headers([
			['referer', 'https://ref.example/'],
			['user-agent', 'Chrome'],
			['accept', 'text/html'],
		]),
		navShape,
	);
	const navNames = navHeaders.map(([k]) => k.toLowerCase());
	assert.ok(navNames.includes('cache-control'));
	assert.ok(navNames.indexOf('user-agent') < navNames.indexOf('referer'));
	assert.equal(navHeaders.find(([k]) => k === 'priority')?.[1], 'u=0, i');

	const preflight = chromeOrderedHeaders(
		new Headers([
			['origin', 'https://app.example'],
			['access-control-request-method', 'POST'],
		]),
		{
			navigation: false,
			destination: 'empty',
			mode: 'cors',
			method: 'OPTIONS',
			preflight: true,
		},
	);
	const preNames = preflight.map(([k]) => k.toLowerCase());
	assert.ok(
		preNames.indexOf('access-control-request-method') <
			preNames.indexOf('origin'),
	);
});
