import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w583-beh-'));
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

test('VirtualAudioContext emits host commands, handles decodeAudioData fallbacks, and guards advanceTime/close', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const cmds = [];
		let decodeMode = 'custom';
		const ctx = new mod.VirtualAudioContext({
			sampleRate: 48000,
			latencyHint: 'interactive',
			onHostCommand: (cmd, transfer) => {
				cmds.push([cmd.type, Array.isArray(transfer) ? transfer.length : 0]);
			},
			onHostDecode: async (_ctxId, _bufId) => {
				if (decodeMode === 'throw') throw new Error('decode boom');
				const b = new mod.VirtualAudioBuffer({
					numberOfChannels: 1,
					length: 16,
					sampleRate: 48000,
				});
				b.getChannelData(0).fill(0.5);
				return b;
			},
		});

		assert.equal(ctx.state, 'running');
		assert.equal(ctx.baseLatency, 128 / 48000);
		assert.deepEqual(cmds[0], ['audio_ctx_create', 0]);

		// empty ArrayBuffer invokes errorCallback and rejects with EncodingError
		let errCbName = '';
		await assert.rejects(
			() =>
				ctx.decodeAudioData(new ArrayBuffer(0), undefined, (err) => {
					errCbName = err.name;
				}),
			(err) => err.name === 'EncodingError',
		);
		assert.equal(errCbName, 'EncodingError');

		// custom host decode invokes successCallback and transfers copy
		let successLen = 0;
		const customBuf = await ctx.decodeAudioData(
			new Uint8Array(32).buffer,
			(buf) => {
				successLen = buf.length;
			},
		);
		assert.equal(customBuf.length, 16);
		assert.equal(successLen, 16);
		assert.equal(customBuf.getChannelData(0)[0], 0.5);
		assert.deepEqual(cmds[1], ['audio_decode', 1]);

		// throwing host decode falls back cleanly to non-empty buffer
		decodeMode = 'throw';
		const fallback = await ctx.decodeAudioData(new Uint8Array(24).buffer);
		assert.equal(fallback.length, 24);
		assert.equal(fallback.sampleRate, 48000);

		// advanceTime ignores invalid deltas and updates getOutputTimestamp()
		const proc = ctx.createScriptProcessor(256, 1, 1);
		proc.connect(ctx.destination);
		let stepped = 0;
		proc.onaudioprocess = () => {
			stepped += 1;
		};
		ctx.advanceTime(-1);
		ctx.advanceTime(NaN);
		ctx.advanceTime(Infinity);
		assert.equal(ctx.currentTime, 0);
		assert.equal(stepped, 0);
		ctx.advanceTime(0.5);
		assert.equal(ctx.currentTime, 0.5);
		assert.deepEqual(ctx.getOutputTimestamp(), {
			contextTime: 0.5,
			performanceTime: 500,
		});
		assert.equal(stepped, 1);

		// suspend/resume/close lifecycle and post-close guards
		await ctx.suspend();
		assert.equal(ctx.state, 'suspended');
		ctx.advanceTime(1);
		assert.equal(ctx.currentTime, 0.5);

		await ctx.resume();
		assert.equal(ctx.state, 'running');

		await ctx.close();
		assert.equal(ctx.state, 'closed');
		await assert.rejects(
			() => ctx.resume(),
			(err) => err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => ctx.suspend(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.deepEqual(
			cmds.map((c) => c[0]),
			[
				'audio_ctx_create',
				'audio_decode',
				'audio_decode',
				'audio_ctx_suspend',
				'audio_ctx_resume',
				'audio_ctx_close',
			],
		);
	} finally {
		await cleanup();
	}
});
