import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w461-beh-'));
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

test('VirtualAudioProcessingEvent, VirtualMediaStreamTrackEvent, and VirtualRTCMessageEvent', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualAudioProcessingEvent('audioprocess', null),
			TypeError,
		);
		const inBuf = new mod.VirtualAudioBuffer({
			numberOfChannels: 1,
			length: 16,
			sampleRate: 48000,
		});
		const outBuf = new mod.VirtualAudioBuffer({
			numberOfChannels: 1,
			length: 16,
			sampleRate: 48000,
		});
		const apEv = new mod.VirtualAudioProcessingEvent('audioprocess', {
			playbackTime: 1.5,
			inputBuffer: inBuf,
			outputBuffer: outBuf,
		});
		assert.equal(apEv.type, 'audioprocess');
		assert.equal(apEv.playbackTime, 1.5);
		assert.equal(apEv.inputBuffer, inBuf);
		assert.equal(apEv.outputBuffer, outBuf);

		assert.throws(
			() =>
				new mod.VirtualAudioProcessingEvent('audioprocess', {
					playbackTime: NaN,
					inputBuffer: inBuf,
					outputBuffer: outBuf,
				}),
			TypeError,
		);

		assert.throws(
			() => new mod.VirtualMediaStreamTrackEvent('addtrack', null),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualMediaStreamTrackEvent('addtrack', {}),
			TypeError,
		);
		const track = new mod.VirtualMediaStreamTrack({ kind: 'video' });
		const mstEv = new mod.VirtualMediaStreamTrackEvent('addtrack', { track });
		assert.equal(mstEv.type, 'addtrack');
		assert.equal(mstEv.track, track);

		const msgStr = new mod.VirtualRTCMessageEvent('ping');
		assert.equal(msgStr.type, 'message');
		assert.equal(msgStr.data, 'ping');

		const buf = new ArrayBuffer(4);
		const msgBuf = new mod.VirtualRTCMessageEvent(buf);
		assert.equal(msgBuf.type, 'message');
		assert.equal(msgBuf.data, buf);
	} finally {
		await cleanup();
	}
});
