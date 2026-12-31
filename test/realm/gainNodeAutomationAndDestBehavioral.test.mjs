import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w463-beh-'));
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

test('VirtualAudioDestinationNode defaults and VirtualGainNode option/command guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualOfflineAudioContext(2, 64, 48000);
		ctx._emitHostCommand = (cmd) => commands.push(cmd);

		const dest = new mod.VirtualAudioDestinationNode(ctx, 6);
		assert.equal(dest.maxChannelCount, 6);
		assert.equal(dest.numberOfInputs, 1);
		assert.equal(dest.numberOfOutputs, 0);
		assert.equal(dest.channelCount, 6);
		assert.equal(dest.channelCountMode, 'explicit');

		const defGain = new mod.VirtualGainNode(ctx, null);
		assert.equal(defGain.gain.value, 1);
		assert.equal(commands.length, 0);

		const nanGain = new mod.VirtualGainNode(ctx, { gain: NaN });
		assert.equal(nanGain.gain.value, 1);
		assert.equal(commands.length, 1);
		assert.equal(commands[0].type, 'audio_gain_set');
		assert.equal(commands[0].method, 'value');

		nanGain.gain.setValueAtTime(0.25, 0.5);
		assert.equal(commands.length, 2);
		assert.equal(commands[1].method, 'setValueAtTime');
		assert.equal(commands[1].value, 0.25);
		assert.equal(commands[1].time, 0.5);
	} finally {
		await cleanup();
	}
});

test('VirtualGainNode applies a-rate gain automation during offline rendering', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 80, 8000);
		const buf = ctx.createBuffer(1, 80, 8000);
		buf.getChannelData(0).fill(1);

		const src = ctx.createBufferSource();
		src.buffer = buf;

		const gain = ctx.createGain();
		gain.gain.setValueAtTime(0.5, 0);
		gain.gain.setValueAtTime(2.0, 0.005);

		src.connect(gain);
		gain.connect(ctx.destination);
		src.start(0);

		const rendered = await ctx.startRendering();
		const ch = rendered.getChannelData(0);
		for (let i = 0; i < 40; i++) {
			assert.equal(ch[i], 0.5);
		}
		for (let i = 40; i < 80; i++) {
			assert.equal(ch[i], 2.0);
		}
	} finally {
		await cleanup();
	}
});
