import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w585-beh-'));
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

test('VirtualMediaRecorder validates mimeType, normalizes bitrates, and enforces state transitions', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.equal(
			mod.VirtualMediaRecorder.isTypeSupported('AUDIO/WEBM; codecs=opus'),
			true,
		);
		assert.equal(mod.VirtualMediaRecorder.isTypeSupported('audio/flac'), false);

		const audioTrack = new mod.VirtualMediaStreamTrack({
			kind: 'audio',
			label: 'mic',
		});
		const audioStream = new mod.VirtualMediaStream([audioTrack]);
		assert.throws(
			() =>
				new mod.VirtualMediaRecorder(audioStream, { mimeType: 'audio/flac' }),
			(err) => err.name === 'NotSupportedError',
		);

		const rec = new mod.VirtualMediaRecorder(audioStream, {
			bitsPerSecond: 64000,
		});
		assert.equal(rec.mimeType, 'audio/webm');
		assert.equal(rec.audioBitsPerSecond, 64000);
		assert.equal(rec.videoBitsPerSecond, 64000);

		const videoTrack = new mod.VirtualMediaStreamTrack({
			kind: 'video',
			label: 'cam',
		});
		const videoStream = new mod.VirtualMediaStream([videoTrack]);
		const vRec = new mod.VirtualMediaRecorder(videoStream, {
			audioBitsPerSecond: -5,
			videoBitsPerSecond: NaN,
		});
		assert.equal(vRec.mimeType, 'video/webm');
		assert.equal(vRec.audioBitsPerSecond, 128000);
		assert.equal(vRec.videoBitsPerSecond, 2500000);

		// inactive guards
		for (const method of ['pause', 'resume', 'requestData', 'stop']) {
			assert.throws(
				() => rec[method](),
				(err) => err.name === 'InvalidStateError',
			);
		}

		const events = [];
		for (const name of ['start', 'pause', 'resume', 'stop']) {
			rec.addEventListener(name, () => events.push(name));
		}
		const chunks = [];
		rec.ondataavailable = (ev) => chunks.push(ev.data);

		rec.start();
		assert.equal(rec.state, 'recording');
		assert.throws(
			() => rec.start(),
			(err) => err.name === 'InvalidStateError',
		);

		rec.resume(); // idempotent while recording
		rec.pause();
		assert.equal(rec.state, 'paused');
		rec.pause(); // idempotent while paused
		rec.requestData();
		rec.resume();
		assert.equal(rec.state, 'recording');
		rec.stop();
		assert.equal(rec.state, 'inactive');

		assert.deepEqual(events, ['start', 'pause', 'resume', 'stop']);
		assert.equal(chunks.length, 2);
		assert.equal(await chunks[0].text(), 'stomp-media-chunk:1:audio/webm:1');
		assert.equal(await chunks[1].text(), 'stomp-media-chunk:2:audio/webm:1');
	} finally {
		await cleanup();
	}
});
