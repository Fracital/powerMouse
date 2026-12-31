import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w581-beh-'));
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

test('VirtualScriptProcessorNode enforces constructor guards and dispatches audioprocess events', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(2, 512, 48000);

		// bufferSize=0 resolves to 4096; valid power-of-two sizes work
		const defNode = new mod.VirtualScriptProcessorNode(ctx, 0, 2, 2);
		assert.equal(defNode.bufferSize, 4096);
		const smallNode = new mod.VirtualScriptProcessorNode(ctx, 256, 1, 2);
		assert.equal(smallNode.bufferSize, 256);

		// invalid buffer sizes throw IndexSizeError
		for (const badSize of [128, 300, 32768, -256, NaN]) {
			assert.throws(
				() => new mod.VirtualScriptProcessorNode(ctx, badSize, 1, 1),
				(err) => err.name === 'IndexSizeError',
			);
		}

		// invalid channel counts throw IndexSizeError
		for (const [inCh, outCh] of [
			[-1, 1],
			[33, 1],
			[1, -1],
			[1, 33],
			[NaN, 1],
		]) {
			assert.throws(
				() => new mod.VirtualScriptProcessorNode(ctx, 256, inCh, outCh),
				(err) => err.name === 'IndexSizeError',
			);
		}

		// both channels 0 throws NotSupportedError
		assert.throws(
			() => new mod.VirtualScriptProcessorNode(ctx, 256, 0, 0),
			(err) => err.name === 'NotSupportedError',
		);

		// VirtualAudioProcessingEvent requires init object
		assert.throws(
			() => new mod.VirtualAudioProcessingEvent('audioprocess', null),
			TypeError,
		);

		// _stepVirtualAudioProcess dispatches audioprocess with expected buffers and playbackTime
		let seen = null;
		smallNode.onaudioprocess = (ev) => {
			seen = ev;
		};
		smallNode._stepVirtualAudioProcess(1.25);
		assert.ok(seen);
		assert.equal(seen.type, 'audioprocess');
		assert.equal(seen.playbackTime, 1.25);
		assert.equal(seen.inputBuffer.length, 256);
		assert.equal(seen.inputBuffer.numberOfChannels, 1);
		assert.equal(seen.outputBuffer.length, 256);
		assert.equal(seen.outputBuffer.numberOfChannels, 2);
	} finally {
		await cleanup();
	}
});
