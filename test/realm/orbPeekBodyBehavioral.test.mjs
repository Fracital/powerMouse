import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w605-beh-'));
	const out = path.join(dir, 'orb.mjs');
	await build({
		entryPoints: ['src/server/orb.ts'],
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

test('peekBody returns truncated head, replays full stream, handles short streams, and forwards cancel', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new TextEncoder();
		const dec = new TextDecoder();

		const src = new ReadableStream({
			start(ctrl) {
				ctrl.enqueue(new Uint8Array(0));
				ctrl.enqueue(enc.encode('abc'));
				ctrl.enqueue(enc.encode('defg'));
				ctrl.enqueue(enc.encode('hij'));
				ctrl.close();
			},
		});
		const { head, body } = await mod.peekBody(src, 5);
		assert.equal(dec.decode(head), 'abcde');
		assert.equal(await new Response(body).text(), 'abcdefghij');

		// short stream closes cleanly
		const short = new ReadableStream({
			start(ctrl) {
				ctrl.enqueue(enc.encode('hi'));
				ctrl.close();
			},
		});
		const sRes = await mod.peekBody(short, 64);
		assert.equal(dec.decode(sRes.head), 'hi');
		assert.equal(await new Response(sRes.body).text(), 'hi');

		// cancel forwards reason to underlying stream
		let cancelledReason = null;
		const longSrc = new ReadableStream({
			pull(ctrl) {
				ctrl.enqueue(enc.encode('xxxx'));
			},
			cancel(reason) {
				cancelledReason = reason;
			},
		});
		const lRes = await mod.peekBody(longSrc, 4);
		assert.equal(dec.decode(lRes.head), 'xxxx');
		await lRes.body.cancel('stop-now');
		assert.equal(cancelledReason, 'stop-now');
	} finally {
		await cleanup();
	}
});
