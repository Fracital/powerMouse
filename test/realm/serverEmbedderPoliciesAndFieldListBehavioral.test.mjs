import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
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

test('embedderPolicies: stores/reads by client and URL with hash stripping and null override', async () => {
	const { rememberEmbedderPolicy, embedderPolicyOf } = await loadBundle(
		`export * from './src/server/embedderPolicies.ts';`,
	);

	assert.equal(embedderPolicyOf('c1', 'https://app.example/doc'), null);

	rememberEmbedderPolicy('https://app.example/doc#a', 'c1', {
		policy: 'require-corp',
	});
	assert.deepEqual(embedderPolicyOf('c1'), { policy: 'require-corp' });
	assert.deepEqual(embedderPolicyOf(undefined, 'https://app.example/doc#b'), {
		policy: 'require-corp',
	});
	// lookup by URL memoizes the client id
	assert.deepEqual(embedderPolicyOf('c2', 'https://app.example/doc'), {
		policy: 'require-corp',
	});
	assert.deepEqual(embedderPolicyOf('c2'), { policy: 'require-corp' });

	// setting null overrides an earlier URL entry and removes the client entry
	rememberEmbedderPolicy('https://app.example/doc', 'c1', null);
	assert.equal(embedderPolicyOf('c1'), null);
	assert.equal(embedderPolicyOf(undefined, 'https://app.example/doc'), null);

	// frame marker is preserved
	rememberEmbedderPolicy('https://app.example/frame', 'c3', {
		policy: 'credentialless',
		frame: true,
	});
	assert.deepEqual(embedderPolicyOf('c3'), {
		policy: 'credentialless',
		frame: true,
	});
});

test('fieldList: returns sorted lowercase [name, value] tuples matching Headers iterator', async () => {
	const { fieldList } = await loadBundle(
		`export * from './src/server/fieldList.ts';`,
	);
	const headers = new Headers([
		['X-Beta', '2'],
		['Accept', 'text/html'],
		['X-Alpha', '1'],
	]);
	assert.deepEqual(fieldList(headers), [
		['accept', 'text/html'],
		['x-alpha', '1'],
		['x-beta', '2'],
	]);
	assert.deepEqual(fieldList(new Headers()), []);
});
