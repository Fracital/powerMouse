import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const b64url = (alg, bytes) =>
	createHash(alg)
		.update(bytes)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

describe('src/server/cacheMarks', () => {
	test('generates 64-hex secret, differentiates sites/controllers, and rotates safely', async () => {
		const mod = await loadModule('src/server/cacheMarks.ts');
		const {
			newCacheSecret,
			useCacheSecret,
			cacheMarkOf,
			keepCacheSecretWith,
			renewCacheSecret,
		} = mod;

		assert.equal(cacheMarkOf('https://a.example'), '');

		const secret = newCacheSecret();
		assert.match(secret, /^[0-9a-f]{64}$/);

		useCacheSecret('not-valid-hex');
		assert.equal(cacheMarkOf('https://a.example'), '');

		useCacheSecret(secret);
		assert.equal(cacheMarkOf(null), '');

		const markA = cacheMarkOf('https://a.example');
		const markB = cacheMarkOf('https://b.example');
		const markACtrl = cacheMarkOf('https://a.example', 'ctrl-1');
		assert.match(markA, /^[A-Za-z0-9_-]{16}$/);
		assert.notEqual(markA, markB);
		assert.notEqual(markA, markACtrl);
		assert.equal(cacheMarkOf('https://a.example'), markA);

		const kept = [];
		keepCacheSecretWith(async (next) => {
			kept.push(next);
			throw new Error('disk full');
		});
		await renewCacheSecret();
		assert.equal(kept.length, 1);
		assert.match(kept[0], /^[0-9a-f]{64}$/);
		assert.notEqual(cacheMarkOf('https://a.example'), markA);
	});
});

describe('src/server/integrity', () => {
	test('enforces strongest-algorithm precedence and matches sha256/sha384/sha512', async () => {
		const { integrityHolds } = await loadModule('src/server/integrity.ts');
		const bytes = new TextEncoder().encode('console.log("integrity");');
		const good256 = `256-${b64url('sha256', bytes)}`;
		const good384 = `384-${b64url('sha384', bytes)}`;
		const good512 = `512-${b64url('sha512', bytes)}`;
		const bad512 =
			'512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

		assert.equal(await integrityHolds(bytes, ''), true);
		assert.equal(await integrityHolds(bytes, 'invalid-part'), true);
		assert.equal(await integrityHolds(bytes, good256), true);
		assert.equal(await integrityHolds(bytes, good384), true);
		assert.equal(await integrityHolds(bytes, good512), true);
		assert.equal(await integrityHolds(bytes, `${good256}.${bad512}`), false);
		assert.equal(await integrityHolds(bytes, `${bad512}.${good512}`), true);
	});
});
