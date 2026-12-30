import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadSwEdgeBundleManager() {
	const result = await build({
		entryPoints: ['src/server/edgeBundle.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	const mod = await import(url);
	return mod.SwEdgeBundleManager;
}

test('SwEdgeBundleManager clamps NaN, Infinity, and negative numeric options', async () => {
	const SwEdgeBundleManager = await loadSwEdgeBundleManager();

	const nanMgr = new SwEdgeBundleManager({
		backoffMs: Number.NaN,
		cacheTtlMs: Number.NaN,
		maxEntries: Number.NaN,
		maxCacheBytes: Number.NaN,
		waitTimeoutMs: Number.NaN,
	});
	assert.ok(Number.isFinite(nanMgr.backoffMs) && nanMgr.backoffMs > 0);
	assert.ok(Number.isFinite(nanMgr.cacheTtlMs) && nanMgr.cacheTtlMs > 0);
	assert.ok(Number.isFinite(nanMgr.maxEntries) && nanMgr.maxEntries > 0);
	assert.ok(Number.isFinite(nanMgr.maxCacheBytes) && nanMgr.maxCacheBytes > 0);
	assert.ok(Number.isFinite(nanMgr.waitTimeoutMs) && nanMgr.waitTimeoutMs > 0);

	const negMgr = new SwEdgeBundleManager({
		backoffMs: -100,
		cacheTtlMs: -1,
		maxEntries: -5,
		maxCacheBytes: -10,
		waitTimeoutMs: -Infinity,
	});
	assert.equal(negMgr.backoffMs, 0);
	assert.equal(negMgr.cacheTtlMs, 0);
	assert.equal(negMgr.maxEntries, 0);
	assert.equal(negMgr.maxCacheBytes, 0);
	assert.equal(negMgr.waitTimeoutMs, 0);

	const infMgr = new SwEdgeBundleManager({
		backoffMs: Number.POSITIVE_INFINITY,
		cacheTtlMs: Number.POSITIVE_INFINITY,
		maxEntries: Number.POSITIVE_INFINITY,
		maxCacheBytes: Number.POSITIVE_INFINITY,
		waitTimeoutMs: Number.POSITIVE_INFINITY,
	});
	assert.ok(Number.isFinite(infMgr.backoffMs));
	assert.ok(Number.isFinite(infMgr.cacheTtlMs));
	assert.ok(Number.isFinite(infMgr.maxEntries));
	assert.ok(Number.isFinite(infMgr.maxCacheBytes));
	assert.ok(Number.isFinite(infMgr.waitTimeoutMs));

	const validMgr = new SwEdgeBundleManager({
		backoffMs: 250,
		cacheTtlMs: 5000,
		maxEntries: 64,
		maxCacheBytes: 1024,
		waitTimeoutMs: 450,
	});
	assert.equal(validMgr.backoffMs, 250);
	assert.equal(validMgr.cacheTtlMs, 5000);
	assert.equal(validMgr.maxEntries, 64);
	assert.equal(validMgr.maxCacheBytes, 1024);
	assert.equal(validMgr.waitTimeoutMs, 450);

	assert.equal(
		new SwEdgeBundleManager({ waitTimeoutMs: 750 }).waitTimeoutMs,
		600,
	);
});
