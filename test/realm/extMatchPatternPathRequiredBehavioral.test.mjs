import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/extensions/match.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { patternToRegExp, matchesPattern } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('patternToRegExp rejects match patterns without a path separator', () => {
	assert.equal(patternToRegExp('https://example.com'), null);
	assert.equal(patternToRegExp('*://*.example.com'), null);
	assert.equal(
		matchesPattern('https://example.com', 'https://example.com/'),
		false,
	);
	assert.equal(
		matchesPattern('https://example.com/', 'https://example.com/'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'https://example.com/a/b'),
		true,
	);
});
