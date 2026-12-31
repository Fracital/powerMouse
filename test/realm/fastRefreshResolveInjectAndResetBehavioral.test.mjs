import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w560-beh-'));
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

test('createFastRefreshRuntime resolves family types, injects globals, and resets cleanly', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const refresh = mod.createFastRefreshRuntime();

		// Non-component and unregistered values pass through resolveFamilyType.
		assert.equal(refresh.resolveFamilyType('div'), 'div');
		assert.equal(refresh.resolveFamilyType(null), null);
		function Unreg() {}
		assert.equal(refresh.resolveFamilyType(Unreg), Unreg);
		assert.equal(refresh.getSignatureByType(Unreg), undefined);

		const target = {};
		refresh.injectIntoGlobalObject(target);
		assert.equal(typeof target.$RefreshReg$, 'function');
		assert.equal(typeof target.$RefreshSig$, 'function');

		function ViewV1() {}
		function ViewV2() {}
		refresh.setSignature(ViewV1, 'k1');
		refresh.setSignature(ViewV2, 'k1');
		assert.equal(refresh.getSignatureByType(ViewV1).key, 'k1');

		refresh.register(ViewV1, 'mod:View');
		refresh.register(ViewV2, 'mod:View');
		const rep1 = refresh.performReactRefresh();
		assert.equal(rep1.version, 1);
		assert.equal(refresh.resolveFamilyType(ViewV1), ViewV2);
		assert.equal(refresh.resolveFamilyType(ViewV2), ViewV2);

		refresh.reset();
		assert.equal(refresh.getFamilyByID('mod:View'), undefined);
		assert.equal(refresh.performReactRefresh(), null);

		refresh.register(ViewV1, 'mod:View');
		refresh.register(ViewV2, 'mod:View');
		const rep2 = refresh.performReactRefresh();
		assert.equal(rep2.version, 1);
	} finally {
		await cleanup();
	}
});
