import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w369-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const war = await import(pathToFileURL(out).href);
	return {
		war,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualMediaRecorder state machine start/pause/resume/stop and guards', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const stream = new war.VirtualMediaStream([
			new war.VirtualMediaStreamTrack({ kind: 'audio' }),
		]);
		const rec = new war.VirtualMediaRecorder(stream, {
			mimeType: 'audio/webm',
		});
		assert.equal(rec.state, 'inactive');
		assert.throws(
			() => rec.stop(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => rec.pause(),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => rec.resume(),
			(err) => err.name === 'InvalidStateError',
		);

		const events = [];
		const chunks = [];
		rec.addEventListener('start', () => events.push('start'));
		rec.addEventListener('pause', () => events.push('pause'));
		rec.addEventListener('resume', () => events.push('resume'));
		rec.addEventListener('dataavailable', (ev) => {
			events.push('dataavailable');
			chunks.push(ev.data);
		});
		const stopped = new Promise((resolve) =>
			rec.addEventListener('stop', () => {
				events.push('stop');
				resolve();
			}),
		);

		rec.start();
		assert.equal(rec.state, 'recording');
		assert.throws(
			() => rec.start(),
			(err) => err.name === 'InvalidStateError',
		);
		rec.pause();
		assert.equal(rec.state, 'paused');
		rec.resume();
		assert.equal(rec.state, 'recording');
		rec.requestData();
		rec.stop();
		await stopped;

		assert.equal(rec.state, 'inactive');
		assert.equal(events.includes('start'), true);
		assert.equal(events.includes('pause'), true);
		assert.equal(events.includes('resume'), true);
		assert.equal(events.includes('dataavailable'), true);
		assert.equal(events.includes('stop'), true);
		assert.equal(chunks.length >= 1, true);
	} finally {
		await cleanup();
	}
});

test('VirtualGainNode and VirtualStereoPannerNode offline render scaling', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(2, 16, 8000);
		const buf = ctx.createBuffer(1, 16, 8000);
		buf.getChannelData(0).fill(1.0);

		const src = ctx.createBufferSource();
		src.buffer = buf;

		const gain = ctx.createGain();
		gain.gain.value = 0.5;

		const pan = ctx.createStereoPanner();
		pan.pan.value = 1.0;

		src.connect(gain);
		gain.connect(pan);
		pan.connect(ctx.destination);
		src.start(0);

		const out = await ctx.startRendering();
		assert.equal(out.numberOfChannels, 2);
		assert.ok(Math.abs(out.getChannelData(0)[0]) < 1e-4);
		assert.ok(Math.abs(out.getChannelData(1)[0] - 0.5) < 1e-4);
	} finally {
		await cleanup();
	}
});
