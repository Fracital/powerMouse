import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const built = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('passkeys/cbor encodes canonical CTAP2 CBOR values and rejects non-safe integers', async () => {
	const { encodeCBOR } = await loadModule('src/passkeys/cbor.ts');

	assert.deepEqual([...encodeCBOR(false)], [0xf4]);
	assert.deepEqual([...encodeCBOR(true)], [0xf5]);
	assert.deepEqual([...encodeCBOR(0)], [0x00]);
	assert.deepEqual([...encodeCBOR(23)], [0x17]);
	assert.deepEqual([...encodeCBOR(24)], [0x18, 0x18]);
	assert.deepEqual([...encodeCBOR(-1)], [0x20]);
	assert.deepEqual([...encodeCBOR(-25)], [0x38, 0x18]);
	assert.deepEqual([...encodeCBOR(new Uint8Array([1, 2]))], [0x42, 0x01, 0x02]);
	assert.deepEqual([...encodeCBOR('hi')], [0x62, 0x68, 0x69]);
	assert.deepEqual([...encodeCBOR([1, 2])], [0x82, 0x01, 0x02]);

	// Map keys sorted by encoded length first, then bytewise.
	const map = new Map([
		['bb', 1],
		['a', 2],
		[1, 3],
		[-1, 4],
	]);
	// Expected key order: 1 (0x01), -1 (0x20), 'a' (0x61), 'bb' (0x62, 0x62).
	assert.deepEqual(
		[...encodeCBOR(map)],
		[0xa4, 0x01, 0x03, 0x20, 0x04, 0x61, 0x61, 0x02, 0x62, 0x62, 0x62, 0x01],
	);

	assert.throws(() => encodeCBOR(1.5), RangeError);
	assert.throws(() => encodeCBOR(Number.MAX_SAFE_INTEGER + 1), RangeError);
});

test('passkeys/rpId enforces secure contexts, registrable suffixes, and related-origin label cap', async () => {
	const { mayUsePasskeys, relyingPartyOf } = await loadModule(
		'src/passkeys/rpId.ts',
	);

	assert.equal(mayUsePasskeys(new URL('https://example.com')), true);
	assert.equal(mayUsePasskeys(new URL('http://localhost:8080')), true);
	assert.equal(mayUsePasskeys(new URL('http://127.0.0.1')), true);
	assert.equal(mayUsePasskeys(new URL('http://[::1]')), true);
	assert.equal(mayUsePasskeys(new URL('http://example.com')), false);

	const lookups = {
		domainOf: (h) => {
			if (h === 'com' || h === '127.0.0.1') return null;
			const parts = h.split('.');
			return parts.length >= 2 ? parts.slice(-2).join('.') : null;
		},
		suffixOf: (h) => {
			const parts = h.split('.');
			return parts.length >= 2 ? parts[parts.length - 1] : null;
		},
		wellKnown: async () => ({
			body: JSON.stringify({
				origins: [
					'https://one.test',
					'https://two.test',
					'https://three.test',
					'https://four.test',
					'https://five.test',
					'https://six.test',
				],
			}),
		}),
	};

	const origin = new URL('https://app.example.com');
	assert.deepEqual(await relyingPartyOf(origin, 'example.com', lookups), {
		rpId: 'example.com',
	});
	// Public suffix rejected.
	const badSuffix = await relyingPartyOf(origin, 'com', lookups);
	assert.ok('error' in badSuffix && badSuffix.error[0] === 'SecurityError');
	// IP literal rejected.
	const badIp = await relyingPartyOf(origin, '127.0.0.1', lookups);
	assert.ok('error' in badIp && badIp.error[0] === 'SecurityError');

	// Related origins: 5th label allowed, 6th label rejected due to MAX_LABELS=5.
	assert.deepEqual(
		await relyingPartyOf(new URL('https://five.test'), 'rp.test', lookups),
		{ rpId: 'rp.test' },
	);
	const sixth = await relyingPartyOf(
		new URL('https://six.test'),
		'rp.test',
		lookups,
	);
	assert.ok(
		'error' in sixth &&
			sixth.error[1].includes('limit on the number of eTLD+1'),
	);
});
