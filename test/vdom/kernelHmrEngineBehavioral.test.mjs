import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadHmrEngine() {
	const outDir = join(
		tmpdir(),
		`stomp-kernel-hmr-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'HmrEngine.mjs');
	await esbuild.build({
		entryPoints: ['src/kernel/HmrEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('kernel HmrEngine: dependency extraction, hot-swap state preservation, and rollback', async () => {
	const { mod, cleanup } = await loadHmrEngine();
	try {
		// extractModuleDependencies
		assert.deepEqual(
			mod.extractModuleDependencies(
				`const a = require('./a');\nimport b from './b';\nexport { c } from './c';\nconst d = require("./a");`,
			),
			['./a', './b', './c'],
		);

		const swaps = [];
		const rollbacks = [];
		const hmr = new mod.HmrEngine({
			onHotSwap: (ev) => swaps.push(ev),
			onRollback: (ev) => rollbacks.push(ev),
		});

		const baseRes = hmr.loadModule('base', `exports.val = 10;`);
		assert.equal(baseRes.ok, true);
		assert.equal(baseRes.version, 1);
		assert.equal(baseRes.exports?.val, 10);

		const appV1 = `
			const base = require('base');
			hot.dispose((data) => { data.count = (data.count || 0) + 1; });
			hot.accept(() => {});
			exports.total = base.val + (hot.data.count || 0);
		`;
		const appRes1 = hmr.loadModule('app', appV1, {
			initialState: { count: 5 },
		});
		assert.equal(appRes1.ok, true);
		assert.equal(appRes1.exports?.total, 15);
		assert.deepEqual(hmr.getDependencies('app'), ['base']);
		assert.deepEqual(hmr.getDependents('base'), ['app']);
		assert.deepEqual(hmr.getAffectedModules('base').sort(), ['app', 'base']);

		// Update preserves state through dispose -> nextState
		const appRes2 = hmr.updateModule('app', appV1);
		assert.equal(appRes2.ok, true);
		assert.equal(appRes2.version, 2);
		assert.equal(appRes2.state?.count, 6);
		assert.equal(appRes2.exports?.total, 16);
		assert.equal(swaps.length, 3);

		// Compile error rolls back to version 2
		const badCompile = hmr.updateModule('app', `function (broken {`);
		assert.equal(badCompile.ok, false);
		assert.equal(badCompile.rolledBack, true);
		assert.equal(hmr.getModule('app')?.version, 2);
		assert.equal(rollbacks.at(-1)?.phase, 'compile');

		// Runtime error rolls back and preserves previous state snapshot
		const badRuntime = hmr.updateModule('app', `throw new Error('rt-fail');`);
		assert.equal(badRuntime.ok, false);
		assert.equal(badRuntime.rolledBack, true);
		assert.equal(hmr.getModule('app')?.version, 2);
		assert.equal(hmr.getModule('app')?.state.count, 6);
		assert.equal(rollbacks.at(-1)?.phase, 'runtime');

		// Swap callback error rolls back
		const unsub = hmr.onHotSwap(() => {
			throw new Error('swap-fail');
		});
		const badSwap = hmr.updateModule('app', `exports.total = 99;`);
		unsub();
		assert.equal(badSwap.ok, false);
		assert.equal(badSwap.rolledBack, true);
		assert.equal(rollbacks.at(-1)?.phase, 'swap');
		assert.equal(hmr.getModule('app')?.version, 2);

		// dispose clears modules and blocks further calls
		hmr.dispose();
		assert.equal(hmr.isDisposed, true);
		assert.deepEqual(hmr.listModules(), []);
		assert.throws(() => hmr.loadModule('x', 'exports.x = 1;'), /disposed/);
	} finally {
		cleanup();
	}
});
