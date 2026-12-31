import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w510-beh-'));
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

test('VirtualReadableStream cancel invokes hook, closes reader, and rejects when locked', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let cancelledReason = null;
		const rs = new mod.VirtualReadableStream({
			cancel(reason) {
				cancelledReason = reason;
			},
		});
		const reader = rs.getReader();
		await assert.rejects(() => rs.cancel('locked'), TypeError);

		await reader.cancel('done-now');
		assert.equal(cancelledReason, 'done-now');
		await reader.closed;
		assert.deepEqual(await reader.read(), { value: undefined, done: true });

		let ctrl = null;
		const rsErr = new mod.VirtualReadableStream({
			start(controller) {
				ctrl = controller;
			},
		});
		const errReader = rsErr.getReader();
		const boom = new Error('ctrl-boom');
		ctrl.error(boom);
		await assert.rejects(
			() => errReader.read(),
			(e) => e === boom,
		);
		await assert.rejects(
			() => errReader.closed,
			(e) => e === boom,
		);
	} finally {
		await cleanup();
	}
});
