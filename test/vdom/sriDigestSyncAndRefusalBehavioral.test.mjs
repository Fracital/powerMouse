import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadSriDigest() {
	const result = await esbuild.build({
		entryPoints: ['src/sriDigest.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { dataIntegrity, dataURLBytes, integrityHoldsSync, refusalBytes } =
	await loadSriDigest();

const sri = (alg, bytes) =>
	`${alg}-${createHash(alg).update(bytes).digest('base64')}`;

describe('src/sriDigest integrityHoldsSync, refusalBytes, dataURLBytes, and dataIntegrity', () => {
	test('verifies sha256/sha384 and enforces strongest-rank rule', () => {
		const payload = new TextEncoder().encode('console.log(1);');
		const wrong = new TextEncoder().encode('console.log(2);');
		const h256 = sri('sha256', payload);
		const h384 = sri('sha384', payload);
		const h384Wrong = sri('sha384', wrong);

		assert.equal(integrityHoldsSync(payload, h256), true);
		assert.equal(integrityHoldsSync(payload, h384), true);
		assert.equal(integrityHoldsSync(payload, `${h256} ${h384Wrong}`), false);
		assert.equal(integrityHoldsSync(wrong, ''), true);

		const ref = refusalBytes(h256);
		assert.ok(ref instanceof Uint8Array);
		assert.equal(integrityHoldsSync(ref, h256), false);
		assert.equal(refusalBytes(''), null);
	});

	test('decodes percent/base64 data URLs, strips fragments, and checks dataIntegrity', () => {
		assert.deepEqual(
			Array.from(dataURLBytes('data:text/plain,hi%20there#frag')),
			Array.from(new TextEncoder().encode('hi there')),
		);
		const raw = 'console.log(42);';
		const b64 = Buffer.from(raw).toString('base64');
		const dataUrl = `data:text/javascript;base64,${b64}#ignored`;
		assert.equal(new TextDecoder().decode(dataURLBytes(dataUrl)), raw);

		const validMeta = sri('sha256', new TextEncoder().encode(raw));
		const invalidMeta = sri('sha256', new TextEncoder().encode('other'));
		assert.equal(dataIntegrity(dataUrl, validMeta), true);
		assert.equal(dataIntegrity(dataUrl, invalidMeta), false);
		assert.equal(dataIntegrity('https://example.com/a.js', validMeta), null);
		assert.equal(dataURLBytes('data:text/plain;base64,!!!'), null);
	});
});
