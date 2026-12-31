import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w582-beh-'));
	const out = path.join(dir, 'audio.mjs');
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

test('VirtualScriptProcessorNode renders multi-chunk audio and respects zero output channels', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sampleRate = 48000;
		const length = 600;
		const ctx = new mod.VirtualOfflineAudioContext(2, length, sampleRate);

		const inputBuf = ctx.createBuffer(1, length, sampleRate);
		const srcData = inputBuf.getChannelData(0);
		srcData.fill(0.25);

		const src = ctx.createBufferSource();
		src.buffer = inputBuf;

		const proc = ctx.createScriptProcessor(256, 1, 1);
		const times = [];
		proc.onaudioprocess = (ev) => {
			times.push(ev.playbackTime);
			const inp = ev.inputBuffer.getChannelData(0);
			const out = ev.outputBuffer.getChannelData(0);
			for (let i = 0; i < inp.length; i++) {
				out[i] = inp[i] * 2;
			}
		};

		src.connect(proc);
		proc.connect(ctx.destination);
		src.start(0);

		const rendered = await ctx.startRendering();
		assert.deepEqual(times, [0, 256 / sampleRate, 512 / sampleRate]);
		assert.equal(rendered.getChannelData(0)[0], 0.5);
		assert.equal(rendered.getChannelData(0)[599], 0.5);
		// mono output duplicated to channel 1
		assert.equal(rendered.getChannelData(1)[599], 0.5);

		// zero output channels delivers input but leaves rendered output silent
		const ctx2 = new mod.VirtualOfflineAudioContext(1, 256, sampleRate);
		const src2 = ctx2.createBufferSource();
		src2.buffer = inputBuf;
		const sink = ctx2.createScriptProcessor(256, 1, 0);
		let sawInput = 0;
		sink.onaudioprocess = (ev) => {
			sawInput = ev.inputBuffer.getChannelData(0)[0];
			ev.outputBuffer.getChannelData(0).fill(0.9);
		};
		src2.connect(sink);
		sink.connect(ctx2.destination);
		src2.start(0);

		const silent = await ctx2.startRendering();
		assert.equal(sawInput, 0.25);
		assert.equal(silent.getChannelData(0)[0], 0);
	} finally {
		await cleanup();
	}
});
