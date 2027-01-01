import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/contentPolicies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('refusesAncestors X-Frame-Options fast path matches single, duplicate, multi, empty, and unicode whitespace cases', async () => {
	const { refusesAncestors } = await loadModule();
	const url = new URL('https://example.com/page');
	const same = ['https://example.com'];
	const cross = ['https://parent.example'];
	const xfo = (value) => new Headers({ 'x-frame-options': value });

	// Single values
	assert.equal(refusesAncestors(new Headers(), url, cross), false);
	assert.equal(refusesAncestors(xfo('DENY'), url, same), true);
	assert.equal(refusesAncestors(xfo('SAMEORIGIN'), url, same), false);
	assert.equal(refusesAncestors(xfo('SAMEORIGIN'), url, cross), true);
	assert.equal(refusesAncestors(xfo('ALLOWALL'), url, cross), false);

	// Duplicate values collapse to a single token
	assert.equal(refusesAncestors(xfo('DENY, deny'), url, same), true);
	assert.equal(
		refusesAncestors(xfo('SAMEORIGIN, sameorigin'), url, same),
		false,
	);
	assert.equal(
		refusesAncestors(xfo('SAMEORIGIN, sameorigin'), url, cross),
		true,
	);
	assert.equal(refusesAncestors(xfo('ALLOWALL, allowall'), url, cross), false);

	// Multiple distinct values refuse when any known token is present
	assert.equal(refusesAncestors(xfo('DENY, SAMEORIGIN'), url, same), true);
	assert.equal(refusesAncestors(xfo('ALLOWALL, foo'), url, same), true);
	assert.equal(refusesAncestors(xfo('foo, SAMEORIGIN'), url, same), true);
	assert.equal(refusesAncestors(xfo('foo, bar'), url, cross), false);

	// Empty tokens count as distinct values
	assert.equal(refusesAncestors(xfo(', DENY'), url, same), true);
	assert.equal(refusesAncestors(xfo('ALLOWALL, '), url, same), true);
	assert.equal(refusesAncestors(xfo(', '), url, cross), false);

	// Non-ASCII whitespace trims via fallback
	assert.equal(
		refusesAncestors(
			xfo('\u00a0SAMEORIGIN\u00a0, \u00a0sameorigin'),
			url,
			same,
		),
		false,
	);
	assert.equal(
		refusesAncestors(xfo('\u00a0DENY\u00a0, \u00a0sameorigin'), url, same),
		true,
	);

	// CSP frame-ancestors overrides X-Frame-Options
	assert.equal(
		refusesAncestors(
			new Headers({
				'content-security-policy':
					"frame-ancestors 'self' https://parent.example",
				'x-frame-options': 'DENY, SAMEORIGIN',
			}),
			url,
			cross,
		),
		false,
	);
});
