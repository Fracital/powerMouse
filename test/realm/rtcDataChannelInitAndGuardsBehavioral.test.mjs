import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w470-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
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

test('VirtualRTCDataChannel normalizes init fields and guards send while not open', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualRTCDataChannel('ctl', null);
		assert.equal(def.label, 'ctl');
		assert.equal(def.ordered, true);
		assert.equal(def.maxPacketLifeTime, null);
		assert.equal(def.maxRetransmits, null);
		assert.equal(def.protocol, '');
		assert.equal(def.negotiated, false);
		assert.equal(def.id, null);
		assert.equal(def.readyState, 'connecting');
		assert.equal(def.bufferedAmount, 0);

		assert.throws(
			() => def.send('hi'),
			(err) => err && err.name === 'InvalidStateError',
		);

		const masked = new mod.VirtualRTCDataChannel('bin', {
			ordered: false,
			maxPacketLifeTime: 0x10005,
			maxRetransmits: 7.9,
			protocol: 'proto-1',
			negotiated: true,
			id: 0x10002,
		});
		assert.equal(masked.ordered, false);
		assert.equal(masked.maxPacketLifeTime, 5);
		assert.equal(masked.maxRetransmits, 7);
		assert.equal(masked.protocol, 'proto-1');
		assert.equal(masked.negotiated, true);
		assert.equal(masked.id, 2);

		const nonFinite = new mod.VirtualRTCDataChannel('nf', {
			maxPacketLifeTime: NaN,
			maxRetransmits: Infinity,
			id: -Infinity,
		});
		assert.equal(nonFinite.maxPacketLifeTime, null);
		assert.equal(nonFinite.maxRetransmits, null);
		assert.equal(nonFinite.id, null);
	} finally {
		await cleanup();
	}
});
