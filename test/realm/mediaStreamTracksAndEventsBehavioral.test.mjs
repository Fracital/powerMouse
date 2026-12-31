import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w471-beh-'));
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

test('VirtualMediaStream manages tracks, active transitions, events, and clone', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const a1 = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		const v1 = new mod.VirtualMediaStreamTrack({ kind: 'video' });

		const empty = new mod.VirtualMediaStream();
		assert.equal(empty.active, false);
		assert.deepEqual(empty.getTracks(), []);
		assert.equal(empty.getTrackById('missing'), null);

		const events = [];
		empty.addEventListener('addtrack', (ev) =>
			events.push(`add:${ev.track.kind}`),
		);
		empty.addEventListener('removetrack', (ev) =>
			events.push(`remove:${ev.track.kind}`),
		);
		empty.addEventListener('active', () => events.push('active'));
		empty.addEventListener('inactive', () => events.push('inactive'));

		empty.addTrack(a1);
		empty.addTrack(a1);
		assert.equal(empty.active, true);
		assert.equal(empty.getTrackById(a1.id), a1);
		assert.deepEqual(events, ['add:audio', 'active']);

		empty.addTrack(v1);
		assert.deepEqual(empty.getAudioTracks(), [a1]);
		assert.deepEqual(empty.getVideoTracks(), [v1]);
		assert.deepEqual(events, ['add:audio', 'active', 'add:video']);

		const fromStream = new mod.VirtualMediaStream(empty);
		assert.deepEqual(fromStream.getTracks(), [a1, v1]);

		const deduped = new mod.VirtualMediaStream([a1, a1, v1]);
		assert.equal(deduped.getTracks().length, 2);

		const cloned = empty.clone();
		assert.notEqual(cloned.id, empty.id);
		assert.equal(cloned.getTracks().length, 2);
		assert.notEqual(cloned.getAudioTracks()[0].id, a1.id);
		assert.equal(cloned.getAudioTracks()[0].kind, 'audio');

		empty.removeTrack(new mod.VirtualMediaStreamTrack({ kind: 'audio' }));
		empty.removeTrack(a1);
		assert.equal(empty.active, true);
		empty.removeTrack(v1);
		assert.equal(empty.active, false);
		assert.deepEqual(events, [
			'add:audio',
			'active',
			'add:video',
			'remove:audio',
			'remove:video',
			'inactive',
		]);
	} finally {
		await cleanup();
	}
});
