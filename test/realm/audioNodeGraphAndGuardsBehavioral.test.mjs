import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w465-beh-'));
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

test('VirtualAudioNode validates channel properties and connect/disconnect graph', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx1 = new mod.VirtualOfflineAudioContext(2, 64, 8000);
		const ctx2 = new mod.VirtualOfflineAudioContext(2, 64, 8000);

		const a = new mod.VirtualAudioNode(ctx1, 1, 1, null);
		const b = new mod.VirtualAudioNode(ctx1, 1, 1, {
			channelCount: 4.9,
			channelCountMode: 'clamped-max',
			channelInterpretation: 'discrete',
		});
		const other = new mod.VirtualAudioNode(ctx2, 1, 1);
		const gain = ctx1.createGain();

		assert.equal(a.channelCount, 2);
		assert.equal(a.channelCountMode, 'max');
		assert.equal(a.channelInterpretation, 'speakers');
		assert.equal(b.channelCount, 4);
		assert.equal(b.channelCountMode, 'clamped-max');
		assert.equal(b.channelInterpretation, 'discrete');

		assert.throws(
			() => {
				a.channelCount = 0;
			},
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => {
				a.channelCount = 33;
			},
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(
			() => {
				a.channelCount = NaN;
			},
			(err) => err && err.name === 'NotSupportedError',
		);
		assert.throws(() => {
			a.channelCountMode = 'invalid';
		}, TypeError);
		assert.throws(() => {
			a.channelInterpretation = 'invalid';
		}, TypeError);

		assert.throws(
			() => a.connect(b, 1, 0),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => a.connect(b, 0, 1),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => a.connect(other),
			(err) => err && err.name === 'InvalidAccessError',
		);

		assert.equal(a.connect(b), b);
		assert.equal(a._outputNodes.has(b), true);
		assert.equal(b._inputNodes.has(a), true);

		a.connect(gain.gain);
		assert.equal(a._outputParams.has(gain.gain), true);

		a.disconnect(gain.gain);
		assert.equal(a._outputParams.has(gain.gain), false);
		assert.equal(a._outputNodes.has(b), true);

		a.disconnect();
		assert.equal(a._outputNodes.has(b), false);
		assert.equal(b._inputNodes.has(a), false);
	} finally {
		await cleanup();
	}
});
