import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w558-beh-'));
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

test('createFastRefreshRuntime tracks families, compares custom hook signatures, and handles errors/cycles', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const refresh = mod.createFastRefreshRuntime();

		// Non-component values are ignored by register.
		refresh.register(null, 'ignored');
		refresh.register(42, 'ignored2');
		assert.equal(refresh.getFamilyByID('ignored'), undefined);

		function useA() {}
		function useB() {}
		// Circular custom hook reference must not stack overflow.
		refresh.setSignature(useA, 'hookA', false, () => [useB]);
		refresh.setSignature(useB, 'hookB', false, () => [useA]);

		function CompV1() {}
		function CompV2Same() {}
		function CompV3Changed() {}
		function CompV4Throw() {}

		refresh.setSignature(CompV1, 'k1', false, () => [useA, undefined]);
		refresh.setSignature(CompV2Same, 'k1', false, () => [useA, undefined]);
		refresh.setSignature(CompV3Changed, 'k2', false, () => [useA]);
		refresh.setSignature(CompV4Throw, 'k1', false, () => {
			throw new Error('hook lookup failed');
		});

		const cNew = refresh.compareSignatures(null, CompV1);
		assert.equal(cNew.preserved, false);
		assert.equal(cNew.reason, 'new-component');

		const cSame = refresh.compareSignatures(CompV1, CompV2Same);
		assert.equal(cSame.preserved, true);
		assert.equal(cSame.reason, 'unchanged');

		const cChg = refresh.compareSignatures(CompV1, CompV3Changed);
		assert.equal(cChg.preserved, false);
		assert.equal(cChg.reason, 'signature-changed');

		const cThrow = refresh.compareSignatures(CompV1, CompV4Throw);
		assert.equal(cThrow.preserved, false);
		assert.equal(cThrow.reason, 'signature-changed');
		assert.ok(cThrow.nextKey.includes('__custom_hook_error__'));

		// Register and perform refresh updates family version and invokes listeners.
		const reports = [];
		const unsub = refresh.subscribe((r) => reports.push(r));
		refresh.register(CompV1, 'app:Comp');
		refresh.register(CompV2Same, 'app:Comp');
		const rep = refresh.performReactRefresh();
		assert.equal(rep.updatedFamilies.length, 1);
		assert.equal(rep.preservedFamilies.length, 1);
		assert.equal(rep.remountedFamilies.length, 0);
		assert.equal(refresh.getFamilyByID('app:Comp').current, CompV2Same);
		assert.equal(refresh.getFamilyByID('app:Comp').previous, CompV1);
		assert.equal(refresh.getFamilyByID('app:Comp').version, 2);
		assert.equal(reports.length, 1);

		unsub();
		refresh.register(CompV3Changed, 'app:Comp');
		const rep2 = refresh.performReactRefresh();
		assert.equal(rep2.remountedFamilies.length, 1);
		assert.equal(reports.length, 1);
	} finally {
		await cleanup();
	}
});
