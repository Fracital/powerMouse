import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1014-beh-'));
	const lowererOut = path.join(dir, 'compartmentLowerer.mjs');
	const vmOut = path.join(dir, 'StompVM.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/compartmentLowerer.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: lowererOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/StompVM.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: vmOut,
			logLevel: 'silent',
		}),
	]);
	const [lowerer, vm] = await Promise.all([
		import(pathToFileURL(lowererOut).href),
		import(pathToFileURL(vmOut).href),
	]);
	return { dir, lowerer, vm };
}

test('compartmentLowerer and StompVM use single-iterator batch eviction', () => {
	const lowererSrc = readFileSync('src/realm/compartmentLowerer.ts', 'utf8');
	const vmSrc = readFileSync('src/realm/StompVM.ts', 'utf8');
	assert.equal(lowererSrc.includes('lowerCache.keys().next().value'), false);
	assert.ok(
		lowererSrc.includes('for (const [oldestKey, oldest] of lowerCache)'),
	);
	assert.equal(
		vmSrc.includes('SCRIPT_COMPILE_CACHE.keys().next().value'),
		false,
	);
	assert.ok(
		vmSrc.includes('for (const [oldest, oldEntry] of SCRIPT_COMPILE_CACHE)'),
	);
});

test('compartmentLowerer batch eviction drops 1/8 oldest entries and preserves results', async () => {
	const { dir, lowerer, vm } = await loadModules();
	try {
		lowerer.clearCompartmentLowerCache();
		for (let i = 0; i < 512; i++) {
			const res = lowerer.lowerCompartmentScript(`var __w1014_${i} = ${i};`);
			assert.ok(res.code.includes(String(i)));
		}
		assert.equal(lowerer.getCompartmentLowerCacheSize(), 512);

		// 513th distinct script triggers 1/8 (64) batch eviction before insert.
		const extra = lowerer.lowerCompartmentScript('var __w1014_512 = 512;');
		assert.ok(extra.code.includes('512'));
		assert.equal(lowerer.getCompartmentLowerCacheSize(), 512 - 64 + 1);

		// Evicted oldest script and retained newest script both produce valid output.
		const oldestAgain = lowerer.lowerCompartmentScript('var __w1014_0 = 0;');
		assert.ok(oldestAgain.code.includes('__w1014_0'));
		const newestAgain = lowerer.lowerCompartmentScript(
			'var __w1014_512 = 512;',
		);
		assert.equal(newestAgain.code, extra.code);

		// StompVM SCRIPT_COMPILE_CACHE eviction keeps execution results exact.
		const ctx = vm.createContext({});
		try {
			for (let i = 0; i < 520; i++) {
				const s = new vm.Script(`(${i} + 1)`);
				assert.equal(s.runInContext(ctx), i + 1);
			}
			const s0 = new vm.Script('(0 + 1)');
			assert.equal(s0.runInContext(ctx), 1);
			const s519 = new vm.Script('(519 + 1)');
			assert.equal(s519.runInContext(ctx), 520);
		} finally {
			vm.disposeContext(ctx);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
