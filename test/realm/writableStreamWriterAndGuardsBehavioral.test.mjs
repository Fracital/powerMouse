import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w509-beh-'));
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

test('VirtualWritableStream enforces locking, writes sequentially, closes, and aborts', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const log = [];
		let closed = false;
		const ws = new mod.VirtualWritableStream(
			{
				write(chunk) {
					log.push(chunk);
				},
				close() {
					closed = true;
				},
			},
			{ highWaterMark: 2 },
		);

		assert.equal(ws.locked, false);
		const writer = ws.getWriter();
		assert.equal(ws.locked, true);
		assert.equal(writer.desiredSize, 2);
		assert.throws(() => ws.getWriter(), TypeError);
		await assert.rejects(() => ws.abort('locked'), TypeError);

		await writer.ready;
		await writer.write('one');
		await writer.write('two');
		await writer.close();
		await writer.closed;
		assert.deepEqual(log, ['one', 'two']);
		assert.equal(closed, true);

		writer.releaseLock();
		assert.equal(ws.locked, false);
		await assert.rejects(() => writer.write('after-release'), TypeError);

		let abortedReason = null;
		const ws2 = new mod.VirtualWritableStream({
			abort(reason) {
				abortedReason = reason;
			},
		});
		const err = new Error('writer-abort');
		await ws2.abort(err);
		assert.equal(abortedReason, err);
		const w2 = ws2.getWriter();
		await assert.rejects(
			() => w2.closed,
			(e) => e === err,
		);
		await assert.rejects(
			() => w2.write('nope'),
			(e) => e === err,
		);
	} finally {
		await cleanup();
	}
});
