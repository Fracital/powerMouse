import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w475-beh-'));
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

test('VirtualOscillatorNode validates options, type setter, periodicWave, and emits host commands', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);
		ctx._emitHostCommand = (cmd) => commands.push(cmd);

		const def = new mod.VirtualOscillatorNode(ctx, null);
		assert.equal(def.type, 'sine');
		assert.equal(def.frequency.value, 440);
		assert.equal(def.detune.value, 0);

		const nf = new mod.VirtualOscillatorNode(ctx, {
			frequency: NaN,
			detune: Infinity,
			type: 'triangle',
		});
		assert.equal(nf.type, 'triangle');
		assert.equal(nf.frequency.value, 440);
		assert.equal(nf.detune.value, 0);

		assert.throws(
			() => {
				def.type = 'custom';
			},
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(() => {
			def.type = 'noise';
		}, TypeError);

		const wave = new mod.VirtualPeriodicWave(ctx, {
			real: [0, 0],
			imag: [0, 1],
		});
		def.setPeriodicWave(wave);
		assert.equal(def.type, 'custom');

		def.start(0.1);
		assert.equal(commands.length, 1);
		assert.equal(commands[0].type, 'audio_osc_start');
		assert.equal(commands[0].oscType, 'custom');
		assert.equal(commands[0].frequency, 440);
		assert.equal(commands[0].when, 0.1);

		def.stop(0.2);
		assert.equal(commands.length, 2);
		assert.equal(commands[1].type, 'audio_osc_stop');
		assert.equal(commands[1].when, 0.2);

		def.type = 'square';
		assert.equal(def.type, 'square');
	} finally {
		await cleanup();
	}
});
