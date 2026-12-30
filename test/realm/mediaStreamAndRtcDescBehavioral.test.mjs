import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w341-beh-'));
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

test('VirtualMediaStreamTrack lifecycle, constraints, cloning, and mute events', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const track = new war.VirtualMediaStreamTrack({
			kind: 'video',
			id: 'vid-1',
			settings: { width: 640 },
		});
		assert.equal(track.id, 'vid-1');
		assert.equal(track.kind, 'video');
		assert.equal(track.readyState, 'live');
		assert.equal(track.getSettings().width, 640);
		assert.equal(track.getCapabilities().frameRate.max, 60);

		await track.applyConstraints({ width: 1280, frameRate: 24 });
		assert.equal(track.getSettings().width, 1280);
		assert.equal(track.getSettings().frameRate, 24);
		// defensive copy check
		const c = track.getConstraints();
		c.width = 1;
		assert.equal(track.getConstraints().width, 1280);

		const events = [];
		track.addEventListener('mute', () => events.push('mute'));
		track.addEventListener('unmute', () => events.push('unmute'));
		track.addEventListener('ended', () => events.push('ended'));
		track._setMuted(true);
		track._setMuted(true); // idempotent
		track._setMuted(false);
		assert.deepEqual(events, ['mute', 'unmute']);

		const liveClone = track.clone();
		assert.equal(liveClone.readyState, 'live');
		assert.notEqual(liveClone.id, track.id);

		track._endFromSource();
		track._endFromSource(); // idempotent
		assert.equal(track.readyState, 'ended');
		assert.deepEqual(events, ['mute', 'unmute', 'ended']);

		const endedClone = track.clone();
		assert.equal(endedClone.readyState, 'ended');
	} finally {
		await cleanup();
	}
});

test('VirtualMediaStream add/remove/dedup, active/inactive events, and clone', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const stream = new war.VirtualMediaStream();
		assert.equal(stream.active, false);
		const evs = [];
		stream.addEventListener('addtrack', (e) => evs.push(['add', e.track.id]));
		stream.addEventListener('removetrack', (e) =>
			evs.push(['remove', e.track.id]),
		);
		stream.addEventListener('active', () => evs.push(['active']));
		stream.addEventListener('inactive', () => evs.push(['inactive']));

		const a = new war.VirtualMediaStreamTrack({ kind: 'audio', id: 'a1' });
		const v = new war.VirtualMediaStreamTrack({ kind: 'video', id: 'v1' });
		stream.addTrack(a);
		stream.addTrack(a); // dedup
		stream.addTrack(v);
		assert.equal(stream.active, true);
		assert.equal(stream.getTracks().length, 2);
		assert.equal(stream.getAudioTracks().length, 1);
		assert.equal(stream.getVideoTracks().length, 1);
		assert.equal(stream.getTrackById('v1'), v);
		assert.equal(stream.getTrackById('missing'), null);

		const copy = stream.clone();
		assert.equal(copy.getTracks().length, 2);
		assert.notEqual(copy.getTracks()[0].id, a.id);

		stream.removeTrack(a);
		stream.removeTrack(v);
		assert.equal(stream.active, false);
		assert.deepEqual(evs, [
			['add', 'a1'],
			['active'],
			['add', 'v1'],
			['remove', 'a1'],
			['remove', 'v1'],
			['inactive'],
		]);

		assert.throws(
			() => new war.VirtualMediaStreamTrackEvent('addtrack', null),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});

test('VirtualRTCSessionDescription and VirtualRTCIceCandidate parsing and guards', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const desc = new war.VirtualRTCSessionDescription({
			type: 'offer',
			sdp: 'v=0\r\n',
		});
		assert.deepEqual(desc.toJSON(), { type: 'offer', sdp: 'v=0\r\n' });
		assert.throws(
			() => new war.VirtualRTCSessionDescription({ type: 'invalid' }),
			TypeError,
		);

		const empty = new war.VirtualRTCIceCandidate();
		assert.equal(empty.candidate, '');
		assert.equal(empty.sdpMid, null);
		assert.equal(empty.sdpMLineIndex, null);

		assert.throws(
			() =>
				new war.VirtualRTCIceCandidate({
					candidate: 'candidate:1',
					sdpMid: null,
					sdpMLineIndex: null,
				}),
			TypeError,
		);

		const cand = new war.VirtualRTCIceCandidate({
			candidate:
				'candidate:12345 1 tcp 2122260223 192.0.2.1 54321 typ srflx raddr 10.0.0.1 rport 12345 tcptype passive',
			sdpMid: '0',
			sdpMLineIndex: 0,
			usernameFragment: 'ufrag',
		});
		assert.equal(cand.foundation, '12345');
		assert.equal(cand.component, 'rtp');
		assert.equal(cand.protocol, 'tcp');
		assert.equal(cand.priority, 2122260223);
		assert.equal(cand.address, '192.0.2.1');
		assert.equal(cand.port, 54321);
		assert.equal(cand.type, 'srflx');
		assert.equal(cand.relatedAddress, '10.0.0.1');
		assert.equal(cand.relatedPort, 12345);
		assert.equal(cand.tcpType, 'passive');
		assert.equal(cand.usernameFragment, 'ufrag');
	} finally {
		await cleanup();
	}
});
