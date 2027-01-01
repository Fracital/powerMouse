import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as ep from './src/server/embedderPolicies.ts';
				export { allowCallToken } from './src/server/called.ts';
				export { CALL_TOKEN_DIGITS } from './src/transport/messages.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('embedderPolicies remembers by URL and clientId, strips hash, clears on null, and stays bounded', async () => {
	const { ep } = await loadModules();

	ep.rememberEmbedderPolicy('https://a.test/doc#top', 'c1', {
		policy: 'require-corp',
	});
	assert.deepEqual(ep.embedderPolicyOf('c1'), { policy: 'require-corp' });
	assert.deepEqual(ep.embedderPolicyOf('c2', 'https://a.test/doc#other'), {
		policy: 'require-corp',
	});
	// Reading with c2 cached the URL policy onto c2.
	assert.deepEqual(ep.embedderPolicyOf('c2'), { policy: 'require-corp' });

	// Null clears both the URL entry and the given client.
	ep.rememberEmbedderPolicy('https://a.test/doc', 'c1', null);
	assert.equal(ep.embedderPolicyOf('c1'), null);
	assert.equal(ep.embedderPolicyOf(undefined, 'https://a.test/doc'), null);

	// Credentialless frame marker is preserved verbatim.
	ep.rememberEmbedderPolicy('https://b.test/frame', 'c3', {
		policy: 'credentialless',
		frame: true,
	});
	assert.deepEqual(ep.embedderPolicyOf('c3'), {
		policy: 'credentialless',
		frame: true,
	});

	// Inserting > 512 entries evicts oldest entries cleanly.
	for (let i = 0; i < 530; i++) {
		ep.rememberEmbedderPolicy(`https://evict.test/${i}`, `ev-${i}`, {
			policy: 'credentialless',
		});
	}
	assert.equal(ep.embedderPolicyOf('ev-0'), null);
	assert.deepEqual(ep.embedderPolicyOf('ev-529'), {
		policy: 'credentialless',
	});
});

test('called allowCallToken validates hex token shape, rejects duplicates and bad routes', async () => {
	const { allowCallToken, CALL_TOKEN_DIGITS } = await loadModules();

	const validHex = 'a'.repeat(CALL_TOKEN_DIGITS);
	const badLen = 'a'.repeat(CALL_TOKEN_DIGITS - 1);
	const badChar = `G${'a'.repeat(CALL_TOKEN_DIGITS - 1)}`;

	assert.equal(allowCallToken(null, 'https://proxy.test/s/doc', '/s/'), false);
	assert.equal(
		allowCallToken(badLen, 'https://proxy.test/s/doc', '/s/'),
		false,
	);
	assert.equal(
		allowCallToken(badChar, 'https://proxy.test/s/doc', '/s/'),
		false,
	);
	assert.equal(allowCallToken(validHex, 'not a url', '/s/'), false);

	assert.equal(
		allowCallToken(validHex, 'https://proxy.test/s/doc#hash', '/s/'),
		true,
	);
	// Duplicate token is rejected while active.
	assert.equal(
		allowCallToken(validHex, 'https://proxy.test/s/doc2', '/s/'),
		false,
	);
});
