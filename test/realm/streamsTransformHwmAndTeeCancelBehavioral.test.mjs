import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w598-beh-'));
	const out = path.join(dir, 'sc.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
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

test('VirtualTransformStream defaults readable highWaterMark to 0 and accepts null transformer', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let desiredOnStart = null;
		const ts = new mod.VirtualTransformStream({
			start(ctrl) {
				desiredOnStart = ctrl.desiredSize;
			},
		});
		assert.equal(desiredOnStart, 0);

		// explicit highWaterMark is preserved
		let explicitHwm = null;
		new mod.VirtualTransformStream(
			{
				start(ctrl) {
					explicitHwm = ctrl.desiredSize;
				},
			},
			null,
			{ highWaterMark: 4 },
		);
		assert.equal(explicitHwm, 4);

		// null transformer works cleanly (consistent with VirtualReadableStream/VirtualWritableStream)
		const nullTs = new mod.VirtualTransformStream(null);
		const writer = nullTs.writable.getWriter();
		const reader = nullTs.readable.getReader();
		const writePromise = writer.write('hello');
		assert.deepEqual(await reader.read(), { value: 'hello', done: false });
		await writePromise;
		await writer.close();
		assert.deepEqual(await reader.read(), { value: undefined, done: true });
		void ts;
	} finally {
		await cleanup();
	}
});

test('VirtualReadableStream.tee waits for both branches before resolving cancel()', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const cancelledReasons = [];
		const rs = new mod.VirtualReadableStream({
			cancel(reason) {
				cancelledReasons.push(reason);
			},
		});
		const [b1, b2] = rs.tee();

		let b1Resolved = false;
		const p1 = b1.cancel('r1').then(() => {
			b1Resolved = true;
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(b1Resolved, false);
		assert.deepEqual(cancelledReasons, []);

		await b2.cancel('r2');
		await p1;
		assert.equal(b1Resolved, true);
		assert.deepEqual(cancelledReasons, [['r1', 'r2']]);
	} finally {
		await cleanup();
	}
});
