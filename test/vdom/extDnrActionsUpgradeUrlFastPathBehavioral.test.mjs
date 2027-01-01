import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/extensions/dnr/actions.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { upgradeUrl } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('upgradeUrl fast path avoids new URL() for canonical http URLs while matching exact semantics', () => {
	assert.equal(
		upgradeUrl(new URL('http://example.com/a/b?q=1#frag')),
		'https://example.com/a/b?q=1#frag',
	);
	assert.equal(
		upgradeUrl(new URL('http://example.com:80/path')),
		'https://example.com/path',
	);
	assert.equal(
		upgradeUrl(new URL('http://example.com:8080/path')),
		'https://example.com:8080/path',
	);
	assert.equal(
		upgradeUrl(new URL('http://example.com:443/path')),
		'https://example.com/path',
	);
	assert.equal(
		upgradeUrl(new URL('http://[::1]:8080/v6')),
		'https://[::1]:8080/v6',
	);
	assert.equal(
		upgradeUrl(new URL('http://user:pass@example.com/auth')),
		'https://user:pass@example.com/auth',
	);
	assert.equal(
		upgradeUrl(new URL('ftp://files.example.org/pub/readme.txt')),
		'https://files.example.org/pub/readme.txt',
	);
	assert.equal(upgradeUrl(new URL('https://example.com/already')), null);
	assert.equal(upgradeUrl(new URL('ws://example.com/socket')), null);
});
