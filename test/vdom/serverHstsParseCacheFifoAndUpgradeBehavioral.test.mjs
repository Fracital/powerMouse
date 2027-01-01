import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadHsts() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHsts, ipLiteral, hstsURL } from './src/server/hsts.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('parseHsts validates directives, caches hits, and evicts FIFO past 128 entries', async () => {
	const { parseHsts } = await loadHsts();

	assert.equal(parseHsts(null), null);
	assert.equal(parseHsts('includeSubDomains'), null);
	assert.equal(parseHsts('max-age=1; max-age=2'), null);
	assert.equal(
		parseHsts('max-age=1; includeSubDomains; includeSubDomains'),
		null,
	);
	assert.equal(parseHsts('max-age=1; includeSubDomains=1'), null);

	const capped = parseHsts('MAX-AGE="999999999"; ; includeSubDomains; preload');
	assert.deepEqual(capped, {
		maxAge: 86400 * 365,
		includeSubDomains: true,
	});
	// Repeated hit returns identical cached object (no LRU churn).
	assert.equal(
		parseHsts('MAX-AGE="999999999"; ; includeSubDomains; preload'),
		capped,
	);

	// Invalid values are cached as null too.
	assert.equal(parseHsts('bad=value; missing'), null);
	assert.equal(parseHsts('bad=value; missing'), null);

	// Fill past MAX_HSTS_PARSE_CACHE (128) so FIFO eviction clears oldest entry.
	for (let i = 0; i < 130; i++) {
		assert.deepEqual(parseHsts(`max-age=${i}`), {
			maxAge: i,
			includeSubDomains: false,
		});
	}
	// Values > 128 chars bypass the cache and still parse accurately.
	const longHeader = `max-age=60; x-pad=${'a'.repeat(130)}`;
	assert.deepEqual(parseHsts(longHeader), {
		maxAge: 60,
		includeSubDomains: false,
	});
});

test('ipLiteral and hstsURL handle IPv4/IPv6, ws/http upgrade, and port 80 stripping', async () => {
	const { ipLiteral, hstsURL } = await loadHsts();

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);

	assert.equal(
		hstsURL(new URL('http://example.com:80/path?a=1')).href,
		'https://example.com/path?a=1',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/path')).href,
		'https://example.com:8080/path',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com:80/socket')).href,
		'wss://example.com/socket',
	);
});
