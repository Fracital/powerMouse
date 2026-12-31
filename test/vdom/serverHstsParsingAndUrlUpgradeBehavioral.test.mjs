import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadHsts() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { hstsURL, ipLiteral, parseHsts } from './src/server/hsts.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('parseHsts enforces RFC 6797 directives, quoting, clamping, duplicates, and uncached long values', async () => {
	const { parseHsts } = await loadHsts();
	const YEAR = 86400 * 365;

	assert.equal(parseHsts(null), null);
	assert.equal(parseHsts(''), null);
	assert.deepEqual(parseHsts('max-age=0'), {
		maxAge: 0,
		includeSubDomains: false,
	});
	assert.deepEqual(
		parseHsts('; MAX-AGE="\\3600"; ; includeSubDomains; preload'),
		{ maxAge: 3600, includeSubDomains: true },
	);
	assert.deepEqual(parseHsts('max-age=999999999'), {
		maxAge: YEAR,
		includeSubDomains: false,
	});
	assert.equal(parseHsts('max-age=-1'), null);
	assert.equal(parseHsts('max-age=abc'), null);
	assert.equal(parseHsts('max-age=10; max-age=20'), null);
	assert.equal(parseHsts('max-age=10; includeSubDomains=1'), null);
	assert.equal(
		parseHsts('max-age=10; includeSubDomains; includeSubDomains'),
		null,
	);
	assert.equal(parseHsts('includeSubDomains'), null);

	// Header longer than 128 chars bypasses LRU cache and still parses accurately.
	const longHeader = `max-age=120; ${'x=1; '.repeat(30)}includeSubDomains`;
	assert.equal(longHeader.length > 128, true);
	assert.deepEqual(parseHsts(longHeader), {
		maxAge: 120,
		includeSubDomains: true,
	});
});

test('ipLiteral and hstsURL detect IP literals and upgrade http/ws URLs without mutating input', async () => {
	const { hstsURL, ipLiteral } = await loadHsts();

	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.test'), false);

	const http80 = new URL('http://example.test:80/path?a=1');
	assert.equal(hstsURL(http80).href, 'https://example.test/path?a=1');
	assert.equal(http80.protocol, 'http:');

	assert.equal(
		hstsURL(new URL('http://example.test:8080/p')).href,
		'https://example.test:8080/p',
	);
	assert.equal(
		hstsURL(new URL('ws://example.test/sock')).href,
		'wss://example.test/sock',
	);
});
