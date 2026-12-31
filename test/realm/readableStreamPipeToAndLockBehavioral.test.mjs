import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w508-beh-'));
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

test('VirtualReadableStream pipeTo honors preventClose, signal abort, and releaseLock', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const seen = [];
		let closed = false;
		const src = new mod.VirtualReadableStream({
			start(controller) {
				controller.enqueue('x');
				controller.enqueue('y');
				controller.close();
			},
		});
		const sink = new mod.VirtualWritableStream({
			write(chunk) {
				seen.push(chunk);
			},
			close() {
				closed = true;
			},
		});
		await src.pipeTo(sink, { preventClose: true });
		assert.deepEqual(seen, ['x', 'y']);
		assert.equal(closed, false);

		const w = sink.getWriter();
		await w.write('z');
		await w.close();
		assert.deepEqual(seen, ['x', 'y', 'z']);
		assert.equal(closed, true);

		const ac = new AbortController();
		const reason = new Error('pipe-aborted');
		ac.abort(reason);
		const src2 = new mod.VirtualReadableStream({
			start(controller) {
				controller.enqueue(1);
			},
		});
		const sink2 = new mod.VirtualWritableStream({ write() {} });
		await assert.rejects(
			() => src2.pipeTo(sink2, { signal: ac.signal }),
			(err) => err === reason,
		);

		const src3 = new mod.VirtualReadableStream({});
		const reader = src3.getReader();
		const pending = reader.read();
		assert.equal(src3.locked, true);
		reader.releaseLock();
		assert.equal(src3.locked, false);
		await assert.rejects(() => pending, TypeError);
	} finally {
		await cleanup();
	}
});
