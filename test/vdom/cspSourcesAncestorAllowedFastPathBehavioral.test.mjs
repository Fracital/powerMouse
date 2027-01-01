import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/cspSources.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { ancestorAllowed } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('ancestorAllowed computes facts once and preserves extension-origin refusal', () => {
	const self = new URL('https://app.example.com/page');
	const sources = [
		"'self'",
		'https://one.example.org',
		'https://two.example.org',
		'https://three.example.org',
		'https://*.trusted.example.net',
		'https://six.example.org',
	];

	assert.equal(ancestorAllowed([], 'https://app.example.com', self), false);
	assert.equal(ancestorAllowed(sources, 'null', self), false);
	assert.equal(ancestorAllowed(sources, 'https://app.example.com', self), true);
	assert.equal(
		ancestorAllowed(sources, 'https://sub.trusted.example.net', self),
		true,
	);
	assert.equal(
		ancestorAllowed(sources, 'https://evil.example.net', self),
		false,
	);
	// Extension origins are judged like any origin for frame-ancestors, not auto-allowed.
	assert.equal(
		ancestorAllowed(sources, 'chrome-extension://abcdefghijklmnop', self),
		false,
	);
	assert.equal(
		ancestorAllowed(
			['chrome-extension://abcdefghijklmnop'],
			'chrome-extension://abcdefghijklmnop',
			self,
		),
		true,
	);
});
