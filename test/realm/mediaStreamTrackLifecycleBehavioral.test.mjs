import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w418-beh-'));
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

test('VirtualMediaStream tracks add/remove/filter/clone and active state', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const a = new mod.VirtualMediaStreamTrack({ kind: 'audio', label: 'mic' });
		const v = new mod.VirtualMediaStreamTrack({ kind: 'video', label: 'cam' });
		const stream = new mod.VirtualMediaStream([a]);
		assert.equal(stream.active, true);

		// Duplicate addTrack is a no-op.
		stream.addTrack(a);
		stream.addTrack(v);
		assert.equal(stream.getTracks().length, 2);
		assert.deepEqual(stream.getAudioTracks(), [a]);
		assert.deepEqual(stream.getVideoTracks(), [v]);
		assert.equal(stream.getTrackById(a.id), a);
		assert.equal(stream.getTrackById('missing'), null);

		const cloned = stream.clone();
		assert.notEqual(cloned.id, stream.id);
		assert.equal(cloned.getTracks().length, 2);
		assert.notEqual(cloned.getAudioTracks()[0].id, a.id);

		stream.removeTrack(v);
		assert.equal(stream.getVideoTracks().length, 0);
		a.stop();
		assert.equal(stream.active, false);
	} finally {
		await cleanup();
	}
});

test('VirtualMediaStreamTrack clone, constraints, and single stop ended event', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const track = new mod.VirtualMediaStreamTrack({
			kind: 'video',
			constraints: { width: 640 },
		});
		assert.equal(track.readyState, 'live');
		assert.equal(track.getConstraints().width, 640);
		assert.equal(track.getSettings().width, 1280);

		await track.applyConstraints({ width: 1920, frameRate: 60 });
		assert.equal(track.getConstraints().width, 1920);
		assert.equal(track.getConstraints().frameRate, 60);

		let endedCount = 0;
		track.addEventListener('ended', () => {
			endedCount++;
		});
		// Spec: stop() transitions to ended without firing 'ended'.
		track.stop();
		assert.equal(track.readyState, 'ended');
		assert.equal(endedCount, 0);

		const sourceTrack = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		let sourceEnded = 0;
		sourceTrack.addEventListener('ended', () => {
			sourceEnded++;
		});
		sourceTrack._endFromSource();
		sourceTrack._endFromSource();
		assert.equal(sourceTrack.readyState, 'ended');
		assert.equal(sourceEnded, 1);

		const cloned = track.clone();
		assert.notEqual(cloned.id, track.id);
		assert.equal(cloned.kind, 'video');
	} finally {
		await cleanup();
	}
});
