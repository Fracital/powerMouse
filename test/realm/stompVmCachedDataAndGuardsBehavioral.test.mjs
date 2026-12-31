import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w516-beh-'));
	const out = path.join(dir, 'vm.mjs');
	await build({
		entryPoints: ['src/realm/StompVM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('StompVM createContext guards, null-proto stripping, idempotency, and runInContext CSP', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => mod.createContext(null), TypeError);
		assert.throws(() => mod.createContext(42), TypeError);
		assert.throws(() => new mod.Script(123), TypeError);

		const sandbox = { x: 2 };
		assert.equal(Object.getPrototypeOf(sandbox), Object.prototype);
		const ctx = mod.createContext(sandbox, {
			csp: "script-src 'none'",
		});
		assert.equal(ctx, sandbox);
		assert.equal(Object.getPrototypeOf(ctx), null);
		assert.equal(mod.createContext(ctx), ctx);

		const script = new mod.Script('x + 1');
		assert.throws(() => script.runInContext({}), /createContext/);
		assert.throws(() => script.runInContext(ctx), /Blocked by virtual CSP/);

		mod.disposeContext(ctx);
		assert.throws(() => script.runInContext(ctx), /disposed/);
	} finally {
		await cleanup();
	}
});

test('StompVM Script handles produceCachedData, valid/corrupt cachedData, native mode, and rewriter isolation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const code = 'var a = 12; var b = 30; a + b;';
		const producer = new mod.Script(code, {
			filename: 'cache-test.js',
			produceCachedData: true,
		});
		assert.equal(producer.cachedDataProduced, true);
		assert.equal(producer.cachedDataRejected, false);

		const data1 = producer.createCachedData();
		const data2 = producer.createCachedData();
		assert.ok(data1 instanceof Uint8Array);
		assert.ok(data1.byteLength > 0);
		assert.notEqual(data1, data2);
		assert.deepEqual(data1, data2);

		// Mutating the returned copy must not corrupt the cached buffer.
		data2[0] ^= 0xff;
		const freshCopy = producer.createCachedData();
		assert.equal(freshCopy[0], data1[0]);

		// Valid cachedData is accepted and counted as a hit.
		const consumer = new mod.Script(code, {
			filename: 'cache-test.js',
			cachedData: data1,
		});
		assert.equal(consumer.cachedDataRejected, false);
		assert.equal(consumer.stats().cachedDataHits, 1);
		assert.equal(consumer.runInNewContext(), 42);

		// Corrupt cachedData is rejected and falls back cleanly.
		const corrupt = new mod.Script(code, {
			filename: 'cache-test.js',
			cachedData: data2,
		});
		assert.equal(corrupt.cachedDataRejected, true);
		assert.equal(corrupt.stats().cachedDataRejected, 1);
		assert.equal(corrupt.runInNewContext(), 42);

		// Native execution mode reports tier 'native' and runs properly.
		const nativeScript = new mod.Script('21 * 2', {
			filename: 'native-test.js',
			executionMode: 'native',
		});
		assert.equal(nativeScript.executionMode, 'native');
		assert.equal(nativeScript.stats().tier, 'native');
		assert.equal(nativeScript.runInNewContext(), 42);

		// Distinct rewriters do not collide in the compile cache.
		const rwAdd1 = (src) => `${src} + 1`;
		const rwAdd2 = (src) => `${src} + 2`;
		const s1 = new mod.Script('10', {
			filename: 'rw.js',
			rewriter: rwAdd1,
		});
		const s2 = new mod.Script('10', {
			filename: 'rw.js',
			rewriter: rwAdd2,
		});
		assert.notEqual(s1.contentHash, s2.contentHash);
		assert.equal(s1.runInNewContext(), 11);
		assert.equal(s2.runInNewContext(), 12);
	} finally {
		await cleanup();
	}
});
