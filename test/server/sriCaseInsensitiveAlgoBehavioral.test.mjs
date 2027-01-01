import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { integrityMark } from './src/sri.ts';
			export { integrityHolds } from './src/server/integrity.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { integrityMark, integrityHolds } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('SRI scanToken accepts ASCII case-insensitive sha256/sha384/sha512 prefixes', async () => {
	assert.equal(integrityMark('SHA256-AbCd'), ';sri=256-AbCd');
	assert.equal(integrityMark('SHA384-AbCd'), ';sri=384-AbCd');
	assert.equal(integrityMark('ShA512-AbCd'), ';sri=512-AbCd');
	assert.equal(integrityMark('MD5-AbCd'), ';sri=none');

	const bytes = new TextEncoder().encode('hello');
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	const b64 = Buffer.from(digest).toString('base64');
	assert.equal(await integrityHolds(bytes, `SHA256-${b64}`), true);
});
