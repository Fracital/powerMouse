import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w477-beh-'));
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

test('VirtualAudioContext emits lifecycle commands, handles decodeAudioData, and guards closed state', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const def = new mod.VirtualAudioContext(null);
		assert.equal(def.sampleRate, 44100);
		assert.equal(def.state, 'running');
		assert.equal(def.baseLatency, 128 / 44100);

		const commands = [];
		const hostBuf = new mod.VirtualAudioBuffer({
			numberOfChannels: 2,
			length: 24,
			sampleRate: 48000,
		});
		let shouldThrow = false;
		const ctx = new mod.VirtualAudioContext({
			sampleRate: 48000,
			latencyHint: 'interactive',
			onHostCommand: (cmd) => commands.push(cmd),
			onHostDecode: async () => {
				if (shouldThrow) throw new Error('host fail');
				return hostBuf;
			},
		});

		assert.equal(commands[0].type, 'audio_ctx_create');
		assert.equal(commands[0].sampleRate, 48000);
		assert.equal(commands[0].latencyHint, 'interactive');

		const decoded1 = await ctx.decodeAudioData(new ArrayBuffer(10));
		assert.equal(decoded1, hostBuf);
		assert.equal(commands[1].type, 'audio_decode');

		shouldThrow = true;
		const fallback = await ctx.decodeAudioData(new ArrayBuffer(8));
		assert.equal(fallback.length, 8);
		assert.equal(fallback.sampleRate, 48000);

		let errName = '';
		await assert.rejects(
			() =>
				ctx.decodeAudioData(new ArrayBuffer(0), undefined, (e) => {
					errName = e.name;
				}),
			(err) => err && err.name === 'EncodingError',
		);
		assert.equal(errName, 'EncodingError');

		await ctx.suspend();
		assert.equal(ctx.state, 'suspended');
		assert.equal(commands[commands.length - 1].type, 'audio_ctx_suspend');

		await ctx.resume();
		assert.equal(ctx.state, 'running');
		assert.equal(commands[commands.length - 1].type, 'audio_ctx_resume');

		await ctx.close();
		assert.equal(ctx.state, 'closed');
		assert.equal(commands[commands.length - 1].type, 'audio_ctx_close');

		await assert.rejects(
			() => ctx.resume(),
			(err) => err && err.name === 'InvalidStateError',
		);
		await assert.rejects(
			() => ctx.suspend(),
			(err) => err && err.name === 'InvalidStateError',
		);
	} finally {
		await cleanup();
	}
});
