import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadHsts() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHsts, ipLiteral, hstsURL } from './src/server/hsts.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('hsts: parseHsts, ipLiteral, and hstsURL edge cases', async () => {
	const { parseHsts, ipLiteral, hstsURL } = await loadHsts();

	assert.equal(parseHsts(null), null);
	assert.equal(parseHsts(''), null);
	// duplicate max-age or comma-joined headers return null
	assert.equal(parseHsts('max-age=60, max-age=120'), null);
	assert.equal(parseHsts('max-age=60; max-age=120'), null);
	assert.equal(parseHsts('max-age=-1'), null);
	assert.equal(parseHsts('max-age=10; includeSubDomains=true'), null);

	// valid header with capping at 1 year and quoted max-age
	assert.deepEqual(
		parseHsts('max-age="315360000"; IncludeSubDomains; foo=bar'),
		{
			maxAge: 31536000,
			includeSubDomains: true,
		},
	);
	assert.deepEqual(parseHsts('max-age=0; ;'), {
		maxAge: 0,
		includeSubDomains: false,
	});

	// ipLiteral detects IPv4 and bracketed IPv6 only
	assert.equal(ipLiteral('127.0.0.1'), true);
	assert.equal(ipLiteral('[::1]'), true);
	assert.equal(ipLiteral('example.com'), false);
	assert.equal(ipLiteral('123.example.com'), false);

	// hstsURL upgrades http/ws and preserves custom ports
	const https = new URL('https://example.com/');
	assert.equal(hstsURL(https), https);
	assert.equal(
		hstsURL(new URL('http://example.com/a')).href,
		'https://example.com/a',
	);
	assert.equal(
		hstsURL(new URL('http://example.com:8080/a')).href,
		'https://example.com:8080/a',
	);
	assert.equal(
		hstsURL(new URL('ws://example.com/sock')).href,
		'wss://example.com/sock',
	);
});
