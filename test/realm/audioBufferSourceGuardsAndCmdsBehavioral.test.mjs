import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w473-beh-'));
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

test('VirtualAudioBufferSourceNode guards offset/duration and emits play/stop host commands', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const commands = [];
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 8000);
		ctx._emitHostCommand = (cmd) => commands.push(cmd);

		const buf = ctx.createBuffer(1, 16, 8000);
		buf.getChannelData(0).fill(0.5);

		const bad = new mod.VirtualAudioBufferSourceNode(ctx, null);
		assert.equal(bad.buffer, null);
		assert.equal(bad.playbackRate.value, 1);
		assert.equal(bad.detune.value, 0);
		assert.equal(bad.loop, false);

		assert.throws(() => bad.start(0, -1), RangeError);
		assert.throws(() => bad.start(0, NaN), RangeError);
		assert.throws(() => bad.start(0, 0, -0.5), RangeError);
		assert.throws(() => bad.start(0, 0, Infinity), RangeError);

		const src1 = new mod.VirtualAudioBufferSourceNode(ctx, {
			buffer: buf,
			playbackRate: 2,
			detune: 100,
			loop: true,
			loopStart: 0.001,
			loopEnd: 0.002,
		});
		src1.start(0, 0.0005, 0.001);
		assert.equal(commands.length, 1);
		assert.equal(commands[0].type, 'audio_play_buffer');
		assert.equal(commands[0].playbackRate, 2);
		assert.equal(commands[0].detune, 100);
		assert.equal(commands[0].loop, true);
		assert.equal(commands[0].offset, 0.0005);
		assert.equal(commands[0].duration, 0.001);
		assert.ok(Array.isArray(commands[0].channels));
		assert.equal(commands[0].channels.length, 1);
		assert.equal(buf._hostDecoded, true);

		src1.stop(0.01);
		assert.equal(commands[1].type, 'audio_buffer_stop');
		assert.equal(commands[1].when, 0.01);

		const src2 = new mod.VirtualAudioBufferSourceNode(ctx, { buffer: buf });
		src2.start(0);
		assert.equal(commands.length, 3);
		assert.equal(commands[2].type, 'audio_play_buffer');
		assert.equal('channels' in commands[2], false);
	} finally {
		await cleanup();
	}
});
