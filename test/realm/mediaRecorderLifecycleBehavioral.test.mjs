import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w408-beh-'));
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

test('VirtualMediaRecorder defaults mimeType/bitrates and enforces state guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const audioOnly = new mod.VirtualMediaStream([
			new mod.VirtualMediaStreamTrack({ kind: 'audio' }),
		]);
		const recAudio = new mod.VirtualMediaRecorder(audioOnly, {
			bitsPerSecond: 64000,
		});
		assert.equal(recAudio.mimeType, 'audio/webm');
		assert.equal(recAudio.audioBitsPerSecond, 64000);
		assert.equal(recAudio.videoBitsPerSecond, 64000);
		assert.equal(recAudio.state, 'inactive');

		const withVideo = new mod.VirtualMediaStream([
			new mod.VirtualMediaStreamTrack({ kind: 'video' }),
		]);
		const recVideo = new mod.VirtualMediaRecorder(withVideo, {
			audioBitsPerSecond: -10,
			videoBitsPerSecond: Number.NaN,
		});
		assert.equal(recVideo.mimeType, 'video/webm');
		assert.equal(recVideo.audioBitsPerSecond, 128000);
		assert.equal(recVideo.videoBitsPerSecond, 2500000);

		assert.throws(
			() => new mod.VirtualMediaRecorder(audioOnly, { mimeType: 'video/nope' }),
			(err) => err.name === 'NotSupportedError',
		);

		for (const fn of ['pause', 'resume', 'requestData', 'stop']) {
			assert.throws(
				() => recAudio[fn](),
				(err) => err.name === 'InvalidStateError',
			);
		}
	} finally {
		await cleanup();
	}
});

test('VirtualMediaRecorder transitions start, pause, resume, requestData, and stop', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const stream = new mod.VirtualMediaStream([
			new mod.VirtualMediaStreamTrack({ kind: 'audio' }),
		]);
		const rec = new mod.VirtualMediaRecorder(stream);
		const events = [];
		const chunks = [];

		for (const name of ['start', 'pause', 'resume', 'stop']) {
			rec.addEventListener(name, () => events.push(name));
		}
		rec.addEventListener('dataavailable', (ev) => {
			events.push('dataavailable');
			chunks.push(ev.data);
		});

		rec.start();
		assert.equal(rec.state, 'recording');
		assert.throws(
			() => rec.start(),
			(err) => err.name === 'InvalidStateError',
		);

		rec.pause();
		rec.pause();
		assert.equal(rec.state, 'paused');

		rec.resume();
		rec.resume();
		assert.equal(rec.state, 'recording');

		rec.requestData();
		rec.stop();
		assert.equal(rec.state, 'inactive');
		assert.deepEqual(events, [
			'start',
			'pause',
			'resume',
			'dataavailable',
			'dataavailable',
			'stop',
		]);
		assert.equal(chunks.length, 2);
		assert.ok(chunks[0] instanceof mod.VirtualMediaBlob);
		assert.equal(chunks[0].type, 'audio/webm');
	} finally {
		await cleanup();
	}
});
