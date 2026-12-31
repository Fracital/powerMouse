import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w594-beh-'));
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

test('VirtualTransformStream supports identity pass-through, flush, terminate, and error propagation', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// identity pass-through with null transformer
		const id = new mod.VirtualTransformStream(null);
		const idWriter = id.writable.getWriter();
		const idReader = id.readable.getReader();
		await idWriter.write('hello');
		await idWriter.close();
		assert.deepEqual(await idReader.read(), { value: 'hello', done: false });
		assert.deepEqual(await idReader.read(), { value: undefined, done: true });

		// terminate closes readable and errors writable
		const term = new mod.VirtualTransformStream({
			transform(chunk, ctrl) {
				assert.equal(typeof ctrl.desiredSize, 'number');
				if (chunk === 'stop') {
					ctrl.terminate();
					return;
				}
				ctrl.enqueue(chunk.toUpperCase());
			},
		});
		const tw = term.writable.getWriter();
		const tr = term.readable.getReader();
		await tw.write('ok');
		assert.deepEqual(await tr.read(), { value: 'OK', done: false });
		await tw.write('stop');
		assert.deepEqual(await tr.read(), { value: undefined, done: true });
		await assert.rejects(() => tw.write('more'), TypeError);

		// throwing transform errors both sides
		const boom = new Error('transform failed');
		const errTs = new mod.VirtualTransformStream({
			transform() {
				throw boom;
			},
		});
		const ew = errTs.writable.getWriter();
		const er = errTs.readable.getReader();
		await assert.rejects(
			() => ew.write('x'),
			(e) => e === boom,
		);
		await assert.rejects(
			() => er.read(),
			(e) => e === boom,
		);
	} finally {
		await cleanup();
	}
});
