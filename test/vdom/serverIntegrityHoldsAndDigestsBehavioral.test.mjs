import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadIntegrity() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { integrityHolds } from './src/server/integrity.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

const b64Url = (buf) =>
	Buffer.from(buf)
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

async function markOf(algo, bytes) {
	const bits = algo === 'SHA-256' ? '256' : algo === 'SHA-384' ? '384' : '512';
	const digest = await crypto.subtle.digest(algo, bytes);
	return `${bits}-${b64Url(digest)}`;
}

test('integrityHolds follows W3C SRI strongest-algorithm, multi-digest, empty/unknown, and fallback rules', async () => {
	const { integrityHolds } = await loadIntegrity();
	const bytes = new TextEncoder().encode('hello sri');

	assert.equal(await integrityHolds(bytes, ''), true);
	assert.equal(await integrityHolds(bytes, '...'), true);
	assert.equal(await integrityHolds(bytes, '999-unknown'), true);

	const m256 = await markOf('SHA-256', bytes);
	const m384 = await markOf('SHA-384', bytes);
	const m512 = await markOf('SHA-512', bytes);
	const bad384 = await markOf('SHA-384', new TextEncoder().encode('other'));

	assert.equal(await integrityHolds(bytes, m256), true);
	assert.equal(await integrityHolds(bytes, m384), true);
	assert.equal(await integrityHolds(bytes, m512), true);

	// Strongest algorithm wins: matching sha256 does not save a failing sha384.
	assert.equal(await integrityHolds(bytes, `${m256}.${bad384}`), false);
	// Multiple digests of strongest algorithm pass if any matches.
	assert.equal(await integrityHolds(bytes, `${bad384}.${m384}`), true);

	// Fallback path when subtle.digest throws still computes matching digest.
	const origDigest = crypto.subtle.digest;
	crypto.subtle.digest = async () => {
		throw new Error('subtle unavailable');
	};
	try {
		assert.equal(await integrityHolds(bytes, m256), true);
		assert.equal(await integrityHolds(bytes, bad384), false);
	} finally {
		crypto.subtle.digest = origDigest;
	}
});
