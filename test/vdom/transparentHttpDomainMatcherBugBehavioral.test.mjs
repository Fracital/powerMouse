import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransparentHttp() {
	const built = await esbuild.build({
		entryPoints: ['src/transport/transparentHttp.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('compileDomainMatcher ignores malformed empty wildcard patterns *. and *..', async () => {
	const { compileDomainMatcher } = await loadTransparentHttp();

	for (const bad of [['*.'], ['*..'], ['  *.  '], [''], ['.']]) {
		const match = compileDomainMatcher(bad);
		assert.equal(
			match('example.com'),
			false,
			`expected false for pattern ${JSON.stringify(bad)}`,
		);
		assert.equal(match('a.example.com'), false);
	}

	// Valid wildcard and trailing-dot wildcard still match subdomains only.
	const sub = compileDomainMatcher(['*.example.com.', '.test.org']);
	assert.equal(sub('a.example.com'), true);
	assert.equal(sub('b.a.example.com'), true);
	assert.equal(sub('example.com'), false);
	assert.equal(sub('notexample.com'), false);
	assert.equal(sub('sub.test.org'), true);
	assert.equal(sub('test.org'), false);

	// Bare '*' still matches any non-empty hostname.
	const all = compileDomainMatcher(['*']);
	assert.equal(all('example.com'), true);
	assert.equal(all(''), false);
});
