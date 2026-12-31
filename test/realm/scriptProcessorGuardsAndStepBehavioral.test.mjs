import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w479-beh-'));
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

test('VirtualScriptProcessorNode validates sizes/channels and steps audioprocess', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(2, 512, 48000);

		const auto = new mod.VirtualScriptProcessorNode(ctx, 0, 1, 2);
		assert.equal(auto.bufferSize, 4096);
		assert.equal(auto.channelCount, 1);
		assert.equal(auto.channelCountMode, 'explicit');

		for (const badSize of [100, 300, 32768]) {
			assert.throws(
				() => new mod.VirtualScriptProcessorNode(ctx, badSize, 1, 1),
				(err) => err && err.name === 'IndexSizeError',
			);
		}
		assert.throws(
			() => new mod.VirtualScriptProcessorNode(ctx, 256, -1, 1),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => new mod.VirtualScriptProcessorNode(ctx, 256, 1, 33),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => new mod.VirtualScriptProcessorNode(ctx, 256, 0, 0),
			(err) => err && err.name === 'NotSupportedError',
		);

		const proc = new mod.VirtualScriptProcessorNode(ctx, 256, 1, 2);
		let seen = null;
		proc.onaudioprocess = (ev) => {
			seen = ev;
		};
		proc._stepVirtualAudioProcess(1.25);

		assert.ok(seen instanceof mod.VirtualAudioProcessingEvent);
		assert.equal(seen.type, 'audioprocess');
		assert.equal(seen.playbackTime, 1.25);
		assert.equal(seen.inputBuffer.numberOfChannels, 1);
		assert.equal(seen.outputBuffer.numberOfChannels, 2);
		assert.equal(seen.inputBuffer.length, 256);
		assert.equal(seen.outputBuffer.sampleRate, 48000);
	} finally {
		await cleanup();
	}
});
