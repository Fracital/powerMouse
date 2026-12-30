import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-tee-guard-'));
	const outfile = path.join(dir, 'mod.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(outfile).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('VirtualReadableStream.tee wraps branch enqueue calls in try/catch and delivers both branches', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const stream = new mod.VirtualReadableStream({
			start(c) {
				c.enqueue('a');
				c.enqueue('b');
				c.close();
			},
		});
		const [b1, b2] = stream.tee();
		const r1 = b1.getReader();
		const r2 = b2.getReader();
		const out1 = [];
		const out2 = [];
		for (;;) {
			const res = await r1.read();
			if (res.done) break;
			out1.push(res.value);
		}
		for (;;) {
			const res = await r2.read();
			if (res.done) break;
			out2.push(res.value);
		}
		assert.deepEqual(out1, ['a', 'b']);
		assert.deepEqual(out2, ['a', 'b']);
	} finally {
		await cleanup();
	}
});
