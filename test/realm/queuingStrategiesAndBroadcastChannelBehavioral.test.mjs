import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w591-beh-'));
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

test('VirtualByteLengthQueuingStrategy and VirtualCountQueuingStrategy validate init and compute size', async () => {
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
			highWaterMark: '1024',
		});
		assert.equal(bl.highWaterMark, 1024);
		assert.equal(bl.size(new Uint8Array(7)), 7);
		assert.equal(bl.size({ byteLength: 3 }), 3);
		assert.equal(bl.size({}), undefined);

		const cnt = new mod.VirtualCountQueuingStrategy({ highWaterMark: '4' });
		assert.equal(cnt.highWaterMark, 4);
		assert.equal(cnt.size('anything'), 1);
	} finally {
		await cleanup();
	}
});

test('VirtualBroadcastChannel enforces origin partitioning, close guards, and handler delivery', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualBroadcastChannel('ch', null), TypeError);
		assert.throws(
			() =>
				new mod.VirtualBroadcastChannel('ch', { origin: 'https://a.example' }),
			TypeError,
		);

		const hub = new mod.VirtualBroadcastChannelHub();
		const BC_A = mod.createBroadcastChannelConstructor(
			'https://a.example',
			hub,
		);
		const BC_B = mod.createBroadcastChannelConstructor(
			'https://b.example',
			hub,
		);

		const a1 = new BC_A('sync');
		const a2 = new BC_A('sync');
		const b1 = new BC_B('sync');

		const gotA1 = [];
		const gotA2 = [];
		const gotB1 = [];
		a1.onmessage = (ev) => gotA1.push(ev.data);
		a2.onmessage = (ev) => gotA2.push(['prop', ev.data]);
		a2.addEventListener('message', (ev) => gotA2.push(['listener', ev.data]));
		b1.onmessage = (ev) => gotB1.push(ev.data);

		a1.postMessage({ ok: true });
		await new Promise((r) => setTimeout(r, 10));

		assert.deepEqual(gotA1, []);
		assert.deepEqual(gotB1, []);
		assert.deepEqual(gotA2, [
			['prop', { ok: true }],
			['listener', { ok: true }],
		]);

		assert.equal(a1._isClosed(), false);
		a1.close();
		a1.close();
		assert.equal(a1._isClosed(), true);
		assert.throws(
			() => a1.postMessage('after-close'),
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
