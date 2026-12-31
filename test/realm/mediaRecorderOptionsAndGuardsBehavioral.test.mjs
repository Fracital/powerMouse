import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w472-beh-'));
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

test('VirtualMediaRecorder normalizes mimeType, bitrates, and enforces state guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const audioTrack = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		const videoTrack = new mod.VirtualMediaStreamTrack({ kind: 'video' });
		const audioStream = new mod.VirtualMediaStream([audioTrack]);
		const videoStream = new mod.VirtualMediaStream([videoTrack]);

		assert.equal(mod.VirtualMediaRecorder.isTypeSupported('audio/webm'), true);
		assert.equal(
			mod.VirtualMediaRecorder.isTypeSupported('video/x-not-real'),
			false,
		);
		assert.throws(
			() =>
				new mod.VirtualMediaRecorder(audioStream, {
					mimeType: 'video/x-not-real',
				}),
			(err) => err && err.name === 'NotSupportedError',
		);

		const recAudio = new mod.VirtualMediaRecorder(audioStream, null);
		assert.equal(recAudio.mimeType, 'audio/webm');
		assert.equal(recAudio.audioBitsPerSecond, 128000);
		assert.equal(recAudio.videoBitsPerSecond, 2500000);
		assert.equal(recAudio.state, 'inactive');

		const recVideo = new mod.VirtualMediaRecorder(videoStream, {
			bitsPerSecond: 64000,
			audioBitsPerSecond: -1,
		});
		assert.equal(recVideo.mimeType, 'video/webm');
		assert.equal(recVideo.audioBitsPerSecond, 128000);
		assert.equal(recVideo.videoBitsPerSecond, 64000);

		assert.throws(
			() => recAudio.pause(),
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(
			() => recAudio.resume(),
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(
			() => recAudio.requestData(),
			(err) => err && err.name === 'InvalidStateError',
		);

		const events = [];
		for (const ev of ['start', 'pause', 'resume', 'stop']) {
			recAudio.addEventListener(ev, () => events.push(ev));
		}

		recAudio.start();
		assert.equal(recAudio.state, 'recording');
		assert.throws(
			() => recAudio.start(),
			(err) => err && err.name === 'InvalidStateError',
		);

		recAudio.resume();
		recAudio.pause();
		recAudio.pause();
		assert.equal(recAudio.state, 'paused');

		recAudio.resume();
		assert.equal(recAudio.state, 'recording');

		recAudio.stop();
		assert.equal(recAudio.state, 'inactive');
		assert.deepEqual(events, ['start', 'pause', 'resume', 'stop']);
	} finally {
		await cleanup();
	}
});
