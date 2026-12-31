import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w417-beh-'));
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

test('VirtualRTCPeerConnection addTrack, removeTrack, and remote ontrack delivery', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sig = new mod.VirtualRTCSignalingContext();
		const pcA = new mod.VirtualRTCPeerConnection({ signalingContext: sig });
		const pcB = new mod.VirtualRTCPeerConnection({ signalingContext: sig });

		const stream = new mod.VirtualMediaStream();
		const track = new mod.VirtualMediaStreamTrack({ kind: 'video' });
		stream.addTrack(track);

		const sender = pcA.addTrack(track, stream);
		assert.equal(sender.track, track);
		assert.equal(pcA.getSenders().length, 1);
		assert.throws(
			() => pcA.addTrack(track, stream),
			(err) => err.name === 'InvalidAccessError',
		);

		const remoteTracks = [];
		pcB.addEventListener('track', (ev) => {
			remoteTracks.push(ev.track.kind);
		});

		const offer = await pcA.createOffer();
		await pcA.setLocalDescription(offer);
		await pcB.setRemoteDescription(offer);
		const answer = await pcB.createAnswer();
		await pcB.setLocalDescription(answer);
		await pcA.setRemoteDescription(answer);

		await new Promise((r) => setTimeout(r, 15));
		assert.deepEqual(remoteTracks, ['video']);
		assert.equal(pcB.getReceivers().length, 1);

		pcA.removeTrack(sender);
		assert.equal(sender.track, null);
		pcA.close();
		pcB.close();
	} finally {
		await cleanup();
	}
});

test('VirtualRTCDataChannel options, close event, and closed send guard', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const sig = new mod.VirtualRTCSignalingContext();
		const pc = new mod.VirtualRTCPeerConnection({ signalingContext: sig });
		const ch = pc.createDataChannel('ctrl', {
			ordered: false,
			maxRetransmits: 2,
			protocol: 'json',
		});
		assert.equal(ch.label, 'ctrl');
		assert.equal(ch.ordered, false);
		assert.equal(ch.maxRetransmits, 2);
		assert.equal(ch.protocol, 'json');
		assert.equal(ch.binaryType, 'arraybuffer');

		let closed = false;
		ch.addEventListener('close', () => {
			closed = true;
		});
		ch.close();
		assert.equal(ch.readyState, 'closed');
		assert.equal(closed, true);
		assert.throws(
			() => ch.send('nope'),
			(err) => err.name === 'InvalidStateError',
		);
		pc.close();
	} finally {
		await cleanup();
	}
});
