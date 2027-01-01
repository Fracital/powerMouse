import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		entryPoints: ['src/extensions/match.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('matchesPattern and matchesAny preserve exact semantics across port fast path and fallbacks', async () => {
	const { matchesPattern, matchesAny } = await loadMatch();

	// Non-default valid ports (fast path).
	assert.equal(
		matchesPattern('http://localhost/*', 'http://localhost:8080/api'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'https://example.com:8443/app?a=1'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'https://example.com:80/plain'),
		true,
	);
	assert.equal(
		matchesPattern('http://example.com/*', 'http://example.com:443/tls'),
		true,
	);
	assert.equal(
		matchesPattern('http://localhost/*', 'http://localhost:65535/max'),
		true,
	);

	// Default ports fall through to URL normalization (stripped).
	assert.equal(
		matchesPattern('http://example.com/path', 'http://example.com:80/path'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/path', 'https://example.com:443/path'),
		true,
	);
	assert.equal(
		matchesPattern('http://example.com:80/path', 'http://example.com/path'),
		false,
	);

	// Leading-zero port falls through to URL normalization (:08080 -> :8080).
	assert.equal(
		matchesPattern('http://localhost/x', 'http://localhost:08080/x'),
		true,
	);
	assert.equal(
		matchesPattern('http://localhost/*', 'http://localhost:08080/x'),
		true,
	);

	// Out-of-range port falls through and is rejected.
	assert.equal(
		matchesPattern('<all_urls>', 'http://localhost:65536/bad'),
		false,
	);
	assert.equal(
		matchesPattern('<all_urls>', 'https://example.com:99999/bad'),
		false,
	);

	// Fragments and dot segments still fall through to URL normalization.
	assert.equal(
		matchesAny(['http://localhost/api'], 'http://localhost:8080/api#hash'),
		true,
	);
	assert.equal(
		matchesAny(['http://localhost/b'], 'http://localhost:8080/a/../b'),
		true,
	);
	assert.equal(
		matchesAny(['http://localhost/*'], 'http://localhost:8080/a/../b'),
		true,
	);
});
