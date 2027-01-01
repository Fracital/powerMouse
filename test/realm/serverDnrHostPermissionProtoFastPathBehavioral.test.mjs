import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { hostPermissionMatches } from './src/server/dnr.ts';`,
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

test('hostPermissionMatches: http/https/ws/wss fast path, wildcards, ports, and non-web schemes', async () => {
	const { hostPermissionMatches } = await loadDnr();

	// <all_urls> allows web, socket, ftp, file only
	for (const url of [
		'http://example.com/',
		'https://example.com/',
		'ws://example.com/',
		'wss://example.com/',
		'ftp://example.com/',
		'file:///tmp/a',
	]) {
		assert.equal(hostPermissionMatches('<all_urls>', new URL(url)), true, url);
	}
	assert.equal(
		hostPermissionMatches('<all_urls>', new URL('data:text/plain,hi')),
		false,
	);
	assert.equal(
		hostPermissionMatches('<all_urls>', new URL('chrome://settings/')),
		false,
	);

	// wildcard scheme matches http/https/ws/wss and rejects ftp/file/data
	assert.equal(
		hostPermissionMatches(
			'*://example.com/*',
			new URL('https://example.com/a'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches('*://example.com/*', new URL('http://example.com/a')),
		true,
	);
	assert.equal(
		hostPermissionMatches('*://example.com/*', new URL('wss://example.com/s')),
		true,
	);
	assert.equal(
		hostPermissionMatches('*://example.com/*', new URL('ws://example.com/s')),
		true,
	);
	assert.equal(
		hostPermissionMatches('*://example.com/*', new URL('ftp://example.com/f')),
		false,
	);
	assert.equal(
		hostPermissionMatches('*://example.com/*', new URL('file:///tmp/a')),
		false,
	);

	// ws maps to http, wss maps to https
	assert.equal(
		hostPermissionMatches('http://example.com/*', new URL('ws://example.com/')),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'http://example.com/*',
			new URL('wss://example.com/'),
		),
		false,
	);
	assert.equal(
		hostPermissionMatches(
			'https://example.com/*',
			new URL('wss://example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://example.com/*',
			new URL('ws://example.com/'),
		),
		false,
	);
	assert.equal(
		hostPermissionMatches('ftp://example.com/*', new URL('ftp://example.com/')),
		true,
	);
	assert.equal(
		hostPermissionMatches('FTP://EXAMPLE.COM/*', new URL('ftp://example.com/')),
		true,
	);

	// subdomain wildcard and dot-boundary guard
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://a.b.example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://notexample.com/'),
		),
		false,
	);

	// port suffix is ignored in host pattern
	assert.equal(
		hostPermissionMatches(
			'http://example.com:8080/*',
			new URL('http://example.com:3000/x'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches('not-a-pattern', new URL('https://a/')),
		false,
	);
});
