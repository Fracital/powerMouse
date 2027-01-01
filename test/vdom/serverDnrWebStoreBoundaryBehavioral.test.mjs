import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { webStoreRequest } from './src/server/dnr.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { webStoreRequest } = await loadDnr();

describe('webStoreRequest pathname boundary', () => {
	test('matches chromewebstore host and exact /webstore or /webstore/ paths only', () => {
		assert.equal(
			webStoreRequest(new URL('https://chromewebstore.google.com/detail/abc')),
			true,
		);
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstore')),
			true,
		);
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstore/')),
			true,
		);
		assert.equal(
			webStoreRequest(
				new URL('https://chrome.google.com/webstore/category/extensions'),
			),
			true,
		);
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstoreevil/foo')),
			false,
		);
		assert.equal(
			webStoreRequest(new URL('https://chrome.google.com/webstore2')),
			false,
		);
		assert.equal(
			webStoreRequest(new URL('https://example.com/webstore/foo')),
			false,
		);
	});
});
