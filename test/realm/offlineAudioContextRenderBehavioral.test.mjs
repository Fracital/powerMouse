import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w404-beh-'));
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

test('VirtualOfflineAudioContext renders oscillator through gain and fires complete', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext({
			numberOfChannels: 2,
			length: 256,
			sampleRate: 48000,
		});
		assert.equal(ctx.length, 256);
		assert.equal(ctx.sampleRate, 48000);

		const osc = ctx.createOscillator();
		osc.type = 'sine';
		osc.frequency.value = 440;
		const gain = ctx.createGain();
		gain.gain.value = 0.5;
		osc.connect(gain);
		gain.connect(ctx.destination);
		osc.start(0);

		let completeBuf = null;
		ctx.addEventListener('complete', (ev) => {
			completeBuf = ev.renderedBuffer;
		});

		const rendered = await ctx.startRendering();
		assert.equal(rendered.numberOfChannels, 2);
		assert.equal(rendered.length, 256);
		assert.equal(completeBuf, rendered);
		assert.equal(ctx.state, 'closed');
		assert.ok(Math.abs(ctx.currentTime - 256 / 48000) < 1e-9);

		const ch0 = rendered.getChannelData(0);
		let maxAbs = 0;
		for (let i = 0; i < ch0.length; i++) {
			const v = Math.abs(ch0[i]);
			if (v > maxAbs) maxAbs = v;
		}
		assert.ok(maxAbs > 0.1 && maxAbs <= 0.501, `unexpected peak ${maxAbs}`);

		await assert.rejects(
			() => ctx.startRendering(),
			(err) => err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => ctx.resume(),
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualOfflineAudioContext validates constructor options and suspendTime', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(0, 128, 44100),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(33, 128, 44100),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => new mod.VirtualOfflineAudioContext(1, 0, 44100),
			(err) => err.name === 'NotSupportedError',
		);

		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 44100);
		await assert.rejects(
			() => ctx.suspend(-0.1),
			(err) => err.name === 'InvalidStateError',
		);
		await ctx.suspend(0.001);
		assert.equal(ctx.state, 'suspended');
		await ctx.resume();
		assert.equal(ctx.state, 'running');
	} finally {
		await cleanup();
	}
});
