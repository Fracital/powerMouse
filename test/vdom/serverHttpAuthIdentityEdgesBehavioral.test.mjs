import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				requestIdentity,
				forgetAuthorizations,
			} from './src/server/httpAuth.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { requestIdentity, forgetAuthorizations } = mod;

describe('src/server/httpAuth.ts requestIdentity and forgetAuthorizations', () => {
	test('decodes percent-encoded user/password credentials bound to matching URL', () => {
		const url = new URL('https://example.com/private/doc?a=1');
		assert.deepEqual(requestIdentity(null, url), null);

		assert.deepEqual(requestIdentity('alice%40ex:p%3Ass', url), {
			user: 'alice@ex',
			password: 'p:ss',
		});

		assert.deepEqual(
			requestIdentity('alice:secret https://example.com/private/doc?a=1', url),
			{
				user: 'alice',
				password: 'secret',
			},
		);

		// Scheme upgrade to https keeps credentials when host, path, and search match.
		assert.deepEqual(
			requestIdentity('alice:secret http://example.com/private/doc?a=1', url),
			{
				user: 'alice',
				password: 'secret',
			},
		);

		// Redirected URL (different host, path, or query) drops credentials.
		assert.equal(
			requestIdentity(
				'alice:secret https://other.example/private/doc?a=1',
				url,
			),
			null,
		);
		assert.equal(
			requestIdentity('alice:secret https://example.com/other/doc?a=1', url),
			null,
		);
		assert.equal(
			requestIdentity('alice:secret https://example.com/private/doc?a=2', url),
			null,
		);
		assert.equal(requestIdentity('alice:secret not-a-url', url), null);
	});

	test('forgetAuthorizations runs cleanly for empty and populated host filters', () => {
		assert.doesNotThrow(() => forgetAuthorizations('example.com'));
		assert.doesNotThrow(() => forgetAuthorizations());
	});
});
