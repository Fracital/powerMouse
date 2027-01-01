import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadAutofill() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { matchCredentialsForUrl } from './src/vault/AutofillEngine.ts';
				export { CipherType, UriMatchType } from './src/vault/types.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('matchCredentialsForUrl caches RegularExpression URI patterns, invalid regexes, and evicts cleanly past 128 entries', async () => {
	const { CipherType, UriMatchType, matchCredentialsForUrl } =
		await loadAutofill();

	const makeCipher = (id, uri) => ({
		id,
		type: CipherType.Login,
		name: id,
		login: {
			uris: [{ uri, match: UriMatchType.RegularExpression }],
		},
	});

	const cipher = makeCipher(
		'ex',
		'^https://([a-z0-9-]+\\.)?example\\.com/login',
	);
	const bad = makeCipher('bad', '[unclosed');
	for (let i = 0; i < 4; i++) {
		assert.deepEqual(
			matchCredentialsForUrl('https://AUTH.EXAMPLE.COM/login?next=/home', [
				cipher,
				bad,
			]).map((c) => c.id),
			['ex'],
		);
		assert.deepEqual(
			matchCredentialsForUrl('https://other.test/login', [cipher, bad]),
			[],
		);
	}

	// Evict past 128-entry cache limit and confirm evicted and new patterns stay accurate.
	const list = [];
	for (let i = 0; i < 150; i++) {
		list.push(makeCipher(`c${i}`, `^https://acct-${i}\\.example\\.com/auth`));
	}
	assert.deepEqual(
		matchCredentialsForUrl('https://acct-0.example.com/auth', list).map(
			(c) => c.id,
		),
		['c0'],
	);
	assert.deepEqual(
		matchCredentialsForUrl('https://acct-149.example.com/auth', list).map(
			(c) => c.id,
		),
		['c149'],
	);
	assert.deepEqual(
		matchCredentialsForUrl('https://acct-0.example.com/other', list),
		[],
	);
});
