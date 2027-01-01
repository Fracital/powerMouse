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

test('wasm/oom detects OOM errors, isolates throwing reclaimers, and retries once', async () => {
	const {
		isWasmOomError,
		registerWasmOomReclaimer,
		reclaimWasmMemory,
		instantiateWithOomRecovery,
		instantiateSyncWithOomRecovery,
	} = await loadModule('src/wasm/oom.ts');

	assert.equal(isWasmOomError(new RangeError('Out of memory')), true);
	assert.equal(
		isWasmOomError({
			name: 'RangeError',
			message: 'Cannot allocate Wasm memory',
		}),
		true,
	);
	assert.equal(
		isWasmOomError(new Error('WebAssembly.instantiate(): Out of memory')),
		true,
	);
	assert.equal(isWasmOomError(new TypeError('bad arg')), false);
	assert.equal(isWasmOomError(null), false);

	let reclaimed = 0;
	const off1 = registerWasmOomReclaimer(() => {
		throw new Error('reclaimer boom');
	});
	const off2 = registerWasmOomReclaimer(() => {
		reclaimed++;
	});
	try {
		assert.equal(reclaimWasmMemory(), 1);
		assert.equal(reclaimed, 1);

		// Async retry succeeds on second attempt.
		let asyncCalls = 0;
		const asyncRes = await instantiateWithOomRecovery(
			async () => {
				asyncCalls++;
				if (asyncCalls === 1) throw new RangeError('Out of memory');
				return 'ok';
			},
			{ label: 'test-async' },
		);
		assert.equal(asyncRes, 'ok');
		assert.equal(asyncCalls, 2);
		assert.equal(reclaimed, 2);

		// Sync retry wraps persistent OOM in labeled RangeError with cause.
		assert.throws(
			() =>
				instantiateSyncWithOomRecovery(
					() => {
						throw new RangeError('Cannot allocate Wasm memory');
					},
					{ label: 'test-sync' },
				),
			(err) =>
				err instanceof RangeError &&
				err.message.includes('WebAssembly OOM (test-sync)') &&
				err.cause instanceof RangeError,
		);

		// Non-OOM errors propagate without triggering reclaimers.
		const before = reclaimed;
		assert.throws(
			() =>
				instantiateSyncWithOomRecovery(() => {
					throw new SyntaxError('not oom');
				}),
			SyntaxError,
		);
		assert.equal(reclaimed, before);
	} finally {
		off1();
		off2();
	}
});

test('snapshotMask round-trips raw and gzipped snapshots across aligned and unaligned sizes', async () => {
	const {
		maskAdblockSnapshotSync,
		maskAdblockSnapshot,
		unmaskAdblockSnapshot,
	} = await loadModule('src/blocker/snapshotMask.ts');

	for (const size of [0, 1, 2, 3, 4, 7, 15, 16, 1025]) {
		const plain = new Uint8Array(size);
		for (let i = 0; i < size; i++) plain[i] = (i * 37 + 13) & 0xff;

		const syncMasked = maskAdblockSnapshotSync(plain);
		const syncUnmasked = await unmaskAdblockSnapshot(syncMasked);
		assert.deepEqual(syncUnmasked, plain, `sync size=${size}`);

		const gzMasked = await maskAdblockSnapshot(plain);
		const gzMaskedAgain = await maskAdblockSnapshot(gzMasked);
		const gzUnmasked = await unmaskAdblockSnapshot(gzMasked);
		const gzUnmaskedAgain = await unmaskAdblockSnapshot(gzMaskedAgain);
		assert.deepEqual(gzUnmasked, plain, `gz size=${size}`);
		assert.deepEqual(gzUnmaskedAgain, plain, `gz idempotent size=${size}`);
	}
});
