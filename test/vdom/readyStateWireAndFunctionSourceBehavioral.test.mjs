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

test('readyStateWire digests, round-trips, and rejects malformed payloads', async () => {
	const {
		READY_MAX_PAYLOAD_BYTES,
		readyBundleDigest,
		encodeReadyStatePayload,
		decodeReadyStatePayload,
		buildReadyStateEntry,
	} = await loadModule('src/readyStateWire.ts');

	const snap = new TextEncoder().encode('<html><body>hi</body></html>');
	const state = new TextEncoder().encode('{"k":1}');
	const digest = await readyBundleDigest(snap, state);
	assert.match(digest, /^[0-9a-f]{64}$/);
	// Separator byte prevents boundary-shift collisions.
	const digestShifted = await readyBundleDigest(
		new TextEncoder().encode('<html><body>hi</body></html>{'),
		new TextEncoder().encode('"k":1}'),
	);
	assert.notEqual(digest, digestShifted);

	const payload = {
		version: 1,
		rule: 'main-feed',
		firedBy: ['selector', 'networkIdle'],
		elapsedMs: 120,
		nodeCount: 42,
		singleUse: true,
		capturedAt: 1700000000000,
		ttlMs: 30000,
		digest,
	};
	const encoded = encodeReadyStatePayload(payload);
	assert.deepEqual(decodeReadyStatePayload(encoded), payload);

	const entry = buildReadyStateEntry('https://example.test/page', payload);
	assert.equal(entry.payload.byteLength, encoded.byteLength);

	// Reject oversized, wrong version, bad digest, and bad firedBy.
	assert.throws(
		() => decodeReadyStatePayload(new Uint8Array(READY_MAX_PAYLOAD_BYTES + 1)),
		RangeError,
	);
	assert.throws(
		() =>
			decodeReadyStatePayload(
				encodeReadyStatePayload({ ...payload, version: 2 }),
			),
		TypeError,
	);
	assert.throws(
		() =>
			decodeReadyStatePayload(
				encodeReadyStatePayload({ ...payload, digest: 'bad' }),
			),
		TypeError,
	);
	assert.throws(
		() =>
			decodeReadyStatePayload(
				encodeReadyStatePayload({ ...payload, firedBy: ['unknown'] }),
			),
		TypeError,
	);
});

test('functionSource computes deterministic 9-char keys, marks, and safe holder statements', async () => {
	const { sourceKey, functionMark, handlerMark, holderStatement } =
		await loadModule('src/functionSource.ts');

	const k1 = sourceKey('function f() { return 1; }');
	const k2 = sourceKey('function f() { return 1; }');
	const k3 = sourceKey('function f() { return 2; }');
	assert.equal(k1.length, 9);
	assert.match(k1, /^[0-9a-z]{9}$/);
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);

	assert.equal(functionMark(k1, 10, 46), `/*${k1}.a.10*/`);
	assert.equal(handlerMark(k1), `/*${k1}*/`);

	const script = 'const a = 1 * 2;\nconst b = "</script>";\r\n';
	const stmt = holderStatement('$s$j', k1, script);
	assert.ok(stmt && stmt.includes('?.src('));
	assert.equal(stmt.includes('</script'), false);
	assert.equal(stmt.includes('\n'), false);
	assert.equal(stmt.includes('\r'), false);
});
