import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w460-beh-'));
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

test('RTC event classes validate init and defensively copy streams', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualRTCDataChannelEvent('datachannel', null),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualRTCDataChannelEvent('datachannel', {}),
			TypeError,
		);
		const channel = new mod.VirtualRTCDataChannel('chat');
		const dcEv = new mod.VirtualRTCDataChannelEvent('datachannel', { channel });
		assert.equal(dcEv.type, 'datachannel');
		assert.equal(dcEv.channel, channel);

		const iceEmpty = new mod.VirtualRTCPeerConnectionIceEvent('icecandidate');
		assert.equal(iceEmpty.type, 'icecandidate');
		assert.equal(iceEmpty.candidate, null);

		const iceNull = new mod.VirtualRTCPeerConnectionIceEvent(
			'icecandidate',
			null,
		);
		assert.equal(iceNull.candidate, null);

		const cand = new mod.VirtualRTCIceCandidate({
			candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 9999 typ host',
			sdpMid: '0',
			sdpMLineIndex: 0,
		});
		const iceWithCand = new mod.VirtualRTCPeerConnectionIceEvent(
			'icecandidate',
			{ candidate: cand },
		);
		assert.equal(iceWithCand.candidate, cand);

		const track = new mod.VirtualMediaStreamTrack({ kind: 'audio' });
		const receiver = new mod.VirtualRTCRtpReceiver(track);
		const stream = new mod.VirtualMediaStream([track]);
		const inputStreams = [stream];

		const trackEv = new mod.VirtualRTCTrackEvent('track', {
			receiver,
			track,
			streams: inputStreams,
		});
		inputStreams.length = 0;
		assert.equal(trackEv.type, 'track');
		assert.equal(trackEv.receiver, receiver);
		assert.equal(trackEv.track, track);
		assert.deepEqual(trackEv.streams, [stream]);

		const trackNoStreams = new mod.VirtualRTCTrackEvent('track', {
			receiver,
			track,
		});
		assert.deepEqual(trackNoStreams.streams, []);
	} finally {
		await cleanup();
	}
});

test('VirtualOfflineAudioCompletionEvent exposes complete type and renderedBuffer', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const buf = new mod.VirtualAudioBuffer({
			numberOfChannels: 1,
			length: 64,
			sampleRate: 48000,
		});
		const ev = new mod.VirtualOfflineAudioCompletionEvent(buf);
		assert.equal(ev.type, 'complete');
		assert.equal(ev.renderedBuffer, buf);
	} finally {
		await cleanup();
	}
});
