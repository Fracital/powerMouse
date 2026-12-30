import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-badports-sniff-integrity-entry.mjs`;
const bundle = `${outDir}server-badports-sniff-integrity.mjs`;

writeFileSync(
	entry,
	`export { badPort } from ${JSON.stringify(`${root}src/server/badPorts.ts`)};
export { fieldList } from ${JSON.stringify(`${root}src/server/fieldList.ts`)};
export { unknownMime, sniffDocument, saysNosniff, nosniffType, firstBytes } from ${JSON.stringify(`${root}src/server/sniff.ts`)};
export { integrityHolds } from ${JSON.stringify(`${root}src/server/integrity.ts`)};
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
	badPort,
	fieldList,
	unknownMime,
	sniffDocument,
	saysNosniff,
	nosniffType,
	firstBytes,
	integrityHolds,
} = await import(pathToFileURL(bundle).href);

test('badPort and fieldList match Fetch port blocking and Headers entries', () => {
	assert.equal(badPort(new URL('http://example.com:22/')), true);
	assert.equal(badPort(new URL('https://example.com:6667/')), true);
	assert.equal(badPort(new URL('https://example.com:8443/')), false);
	assert.equal(badPort(new URL('https://example.com/')), false);

	const headers = new Headers([
		['X-One', '1'],
		['Accept', 'text/html'],
	]);
	assert.deepEqual(fieldList(headers), [
		['accept', 'text/html'],
		['x-one', '1'],
	]);
});

test('sniff helpers detect unknown MIME, HTML/XML prefixes, nosniff, and read firstBytes', async () => {
	assert.equal(unknownMime(''), true);
	assert.equal(unknownMime('*/*'), true);
	assert.equal(unknownMime('unknown/unknown'), true);
	assert.equal(unknownMime('noslash'), true);
	assert.equal(unknownMime('text/plain'), false);

	const enc = new TextEncoder();
	assert.equal(sniffDocument(enc.encode('  \r\n<?XML version="1.0"?>')), 'xml');
	assert.equal(sniffDocument(enc.encode('\t<!DOCTYPE html>')), 'html');
	assert.equal(sniffDocument(enc.encode('<htmlx>')), 'html');
	assert.equal(sniffDocument(enc.encode('plain text')), null);
	assert.equal(sniffDocument(enc.encode('  ')), null);

	assert.equal(
		saysNosniff(new Headers({ 'X-Content-Type-Options': 'nosniff' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'X-Content-Type-Options': ' NoSniff , extra' })),
		true,
	);
	assert.equal(
		saysNosniff(new Headers({ 'X-Content-Type-Options': 'other' })),
		false,
	);

	assert.equal(
		nosniffType('', ' ; charset=utf-8'),
		'text/plain; charset=utf-8',
	);
	assert.equal(nosniffType('*/*', '*/*'), 'text/plain');
	assert.equal(nosniffType('unknown/unknown', 'unknown/unknown'), null);

	const resp = new Response('abcdef');
	assert.deepEqual(new TextDecoder().decode(await firstBytes(resp, 3)), 'abc');
	assert.equal(await resp.text(), 'abcdef');
	assert.equal((await firstBytes(new Response(null), 10)).length, 0);
	assert.equal((await firstBytes(new Response('x'), 0)).length, 0);
});

test('integrityHolds picks strongest algorithm and verifies base64url marks', async () => {
	const bytes = new TextEncoder().encode('hello stomp');
	const toUrlB64 = (buf) =>
		Buffer.from(buf)
			.toString('base64')
			.replace(/\+/g, '-')
			.replace(/\//g, '_')
			.replace(/=+$/, '');
	const sha256 = toUrlB64(await crypto.subtle.digest('SHA-256', bytes));
	const sha512 = toUrlB64(await crypto.subtle.digest('SHA-512', bytes));

	assert.equal(await integrityHolds(bytes, ''), true);
	assert.equal(await integrityHolds(bytes, 'invalid-mark'), true);
	assert.equal(await integrityHolds(bytes, `256-${sha256}`), true);
	assert.equal(await integrityHolds(bytes, `256-${sha256}.512-wrong`), false);
	assert.equal(await integrityHolds(bytes, `256-wrong.512-${sha512}`), true);
	assert.equal(await integrityHolds(bytes, `512-wrong.512-${sha512}`), true);
});
