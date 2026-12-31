import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w415-beh-'));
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

test('VirtualScriptProcessorNode validates bufferSize and channel counts', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(2, 512, 48000);
		const autoNode = ctx.createScriptProcessor(0, 1, 2);
		assert.equal(autoNode.bufferSize, 4096);

		assert.throws(
			() => ctx.createScriptProcessor(100, 1, 1),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => ctx.createScriptProcessor(300, 1, 1),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => ctx.createScriptProcessor(512, -1, 1),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => ctx.createScriptProcessor(512, 1, 33),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => ctx.createScriptProcessor(512, 0, 0),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualScriptProcessorNode dispatches audioprocess with input/output buffers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(2, 512, 48000);
		const node = ctx.createScriptProcessor(256, 1, 2);
		let seen = null;
		node.addEventListener('audioprocess', (ev) => {
			seen = {
				playbackTime: ev.playbackTime,
				inCh: ev.inputBuffer.numberOfChannels,
				outCh: ev.outputBuffer.numberOfChannels,
				len: ev.outputBuffer.length,
			};
		});
		node._stepVirtualAudioProcess(1.25);
		assert.deepEqual(seen, {
			playbackTime: 1.25,
			inCh: 1,
			outCh: 2,
			len: 256,
		});
	} finally {
		await cleanup();
	}
});
