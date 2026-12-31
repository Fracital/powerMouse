import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w559-beh-'));
	const out = path.join(dir, 'react.mjs');
	await build({
		entryPoints: ['src/realm/reactTsxRuntime.ts'],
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

test('createFastRefreshRuntime handles force-reset, signature transform helper, and getGlobals', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const refresh = mod.createFastRefreshRuntime();
		const globals = refresh.getGlobals();
		assert.equal(typeof globals.$RefreshReg$, 'function');
		assert.equal(typeof globals.$RefreshSig$, 'function');

		function CardV1() {}
		function CardV2() {}
		const sig1 = globals.$RefreshSig$();
		sig1(CardV1, 'useState{count}');
		sig1();

		const sig2 = globals.$RefreshSig$();
		sig2(CardV2, 'useState{count}', true);
		sig2();

		const cmp = refresh.compareSignatures(CardV1, CardV2);
		assert.equal(cmp.preserved, false);
		assert.equal(cmp.reason, 'force-reset');

		globals.$RefreshReg$(CardV1, 'mod:Card');
		globals.$RefreshReg$(CardV2, 'mod:Card');
		const report = refresh.performReactRefresh();
		assert.equal(report.updatedFamilies.length, 1);
		assert.equal(report.remountedFamilies.length, 1);
		assert.equal(refresh.getFamilyByID('mod:Card').current, CardV2);
		assert.equal(refresh.getFamilyByID('mod:Card').previous, CardV1);
		assert.equal(refresh.getFamilyByType(CardV1).current, CardV2);

		// Calling performReactRefresh with no pending updates returns null.
		assert.equal(refresh.performReactRefresh(), null);
	} finally {
		await cleanup();
	}
});
