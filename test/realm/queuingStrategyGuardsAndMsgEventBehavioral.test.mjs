import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w501-beh-'));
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

test('Queuing strategies validate init and VirtualMessageEvent freezes copied ports', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualByteLengthQueuingStrategy(null),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualByteLengthQueuingStrategy({}),
			TypeError,
		);
		assert.throws(() => new mod.VirtualCountQueuingStrategy(null), TypeError);
		assert.throws(() => new mod.VirtualCountQueuingStrategy({}), TypeError);

		const bl = new mod.VirtualByteLengthQueuingStrategy({
			highWaterMark: '16',
		});
		assert.equal(bl.highWaterMark, 16);
		assert.equal(bl.size(new Uint8Array(5)), 5);
		assert.equal(bl.size({}), undefined);

		const cnt = new mod.VirtualCountQueuingStrategy({ highWaterMark: '4' });
		assert.equal(cnt.highWaterMark, 4);
		assert.equal(cnt.size('anything'), 1);

		const emptyEv = new mod.VirtualMessageEvent('message', null);
		assert.equal(emptyEv.type, 'message');
		assert.equal(emptyEv.origin, '');
		assert.equal(emptyEv.lastEventId, '');
		assert.equal(emptyEv.source, null);
		assert.deepEqual(emptyEv.ports, []);
		assert.equal(Object.isFrozen(emptyEv.ports), true);

		const port = new mod.VirtualMessagePort();
		const srcPorts = [port];
		const ev = new mod.VirtualMessageEvent('message', {
			data: { ok: true },
			origin: 'https://a.example',
			lastEventId: 'evt-1',
			source: port,
			ports: srcPorts,
		});
		srcPorts.length = 0;
		assert.equal(ev.origin, 'https://a.example');
		assert.equal(ev.lastEventId, 'evt-1');
		assert.equal(ev.source, port);
		assert.deepEqual(ev.ports, [port]);
		assert.equal(typeof ev.timeStamp, 'number');
	} finally {
		await cleanup();
	}
});
