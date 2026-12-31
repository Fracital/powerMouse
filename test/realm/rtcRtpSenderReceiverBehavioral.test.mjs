import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w459-beh-'));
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

test('VirtualRTCRtpSender handles replaceTrack, parameters, streams, and stats', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const audio1 = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		const audio2 = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		const video1 = new mod.VirtualMediaStreamTrack({ kind: 'video' });
		const streamA = new mod.VirtualMediaStream([audio1]);
		const streamB = new mod.VirtualMediaStream([audio2]);

		const initStreams = [streamA];
		const sender = new mod.VirtualRTCRtpSender(audio1, initStreams);
		initStreams.push(streamB);
		assert.deepEqual(sender._getStreams(), [streamA]);

		await assert.rejects(() => sender.replaceTrack(video1), TypeError);
		assert.equal(sender.track, audio1);

		await sender.replaceTrack(audio2);
		assert.equal(sender.track, audio2);

		const stats = await sender.getStats();
		const entry = stats.get(`outbound-rtp-${audio2.id}`);
		assert.ok(entry);
		assert.equal(entry.type, 'outbound-rtp');
		assert.equal(entry.kind, 'audio');

		await sender.replaceTrack(null);
		assert.equal(sender.track, null);
		assert.equal((await sender.getStats()).size, 0);

		await sender.replaceTrack(video1);
		assert.equal(sender.track, video1);

		const params = sender.getParameters();
		params.extra = true;
		assert.equal('extra' in sender.getParameters(), false);

		await sender.setParameters({ degradationPreference: 'balanced' });
		const updated = sender.getParameters();
		assert.equal(updated.degradationPreference, 'balanced');
		assert.ok(Array.isArray(updated.encodings));

		sender.setStreams(streamA, streamB);
		assert.deepEqual(sender._getStreams(), [streamA, streamB]);
	} finally {
		await cleanup();
	}
});

test('VirtualRTCRtpReceiver exposes parameters, empty sources, and inbound stats', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const track = new mod.VirtualMediaStreamTrack({ kind: 'video' });
		const receiver = new mod.VirtualRTCRtpReceiver(track);

		assert.equal(receiver.track, track);
		const params = receiver.getParameters();
		assert.deepEqual(params.rtcp, {
			cname: 'virtual-remote-cname',
			reducedSize: true,
		});
		params.mutated = 1;
		assert.equal('mutated' in receiver.getParameters(), false);

		assert.deepEqual(receiver.getContributingSources(), []);
		assert.deepEqual(receiver.getSynchronizationSources(), []);

		const stats = await receiver.getStats();
		const entry = stats.get(`inbound-rtp-${track.id}`);
		assert.ok(entry);
		assert.equal(entry.type, 'inbound-rtp');
		assert.equal(entry.kind, 'video');
		assert.equal(entry.packetsReceived, 0);
		assert.equal(entry.bytesReceived, 0);
	} finally {
		await cleanup();
	}
});
