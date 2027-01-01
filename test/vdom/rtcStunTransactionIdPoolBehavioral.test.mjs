import assert from 'node:assert/strict';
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

const { transactionId } = await loadModule('src/rtc/stun.ts');

describe('src/rtc/stun transactionId CSPRNG pool', () => {
	test('returns unique isolated 12-byte IDs and refills across >64 calls', () => {
		const orig = crypto.getRandomValues.bind(crypto);
		let calls = 0;
		crypto.getRandomValues = (arr) => {
			calls++;
			return orig(arr);
		};
		try {
			const seen = new Set();
			const first = transactionId();
			assert.equal(first.length, 12);
			seen.add(Buffer.from(first).toString('hex'));

			const saved = Buffer.from(first);
			first.fill(0xff);
			assert.notDeepEqual(Buffer.from(first), saved);

			for (let i = 1; i < 130; i++) {
				const id = transactionId();
				assert.equal(id.length, 12);
				const hex = Buffer.from(id).toString('hex');
				assert.equal(seen.has(hex), false, `duplicate transactionId at ${i}`);
				seen.add(hex);
			}
			assert.equal(seen.size, 130);
			// 130 IDs / 64 per pool = 3 CSPRNG refills (1, 65, 129)
			assert.equal(calls, 3);
		} finally {
			crypto.getRandomValues = orig;
		}
	});
});
