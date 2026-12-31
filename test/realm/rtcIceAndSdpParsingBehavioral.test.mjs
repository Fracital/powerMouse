import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w407-beh-'));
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

test('VirtualRTCIceCandidate parses relay/tcp attributes and validates sdpMid/sdpMLineIndex', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const empty = new mod.VirtualRTCIceCandidate();
		assert.equal(empty.candidate, '');
		assert.equal(empty.sdpMid, null);
		assert.equal(empty.sdpMLineIndex, null);

		assert.throws(
			() =>
				new mod.VirtualRTCIceCandidate({
					candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host',
					sdpMid: null,
					sdpMLineIndex: null,
				}),
			TypeError,
		);

		const cand = new mod.VirtualRTCIceCandidate({
			candidate:
				'candidate:842163049 2 tcp 1677729535 203.0.113.5 54400 typ relay raddr 192.0.2.1 rport 4000 tcptype active',
			sdpMid: 'audio',
			sdpMLineIndex: 65537,
			usernameFragment: 'ufrag1',
		});
		assert.equal(cand.foundation, '842163049');
		assert.equal(cand.component, 'rtcp');
		assert.equal(cand.protocol, 'tcp');
		assert.equal(cand.priority, 1677729535);
		assert.equal(cand.address, '203.0.113.5');
		assert.equal(cand.port, 54400);
		assert.equal(cand.type, 'relay');
		assert.equal(cand.relatedAddress, '192.0.2.1');
		assert.equal(cand.relatedPort, 4000);
		assert.equal(cand.tcpType, 'active');
		assert.equal(cand.sdpMid, 'audio');
		assert.equal(cand.sdpMLineIndex, 1);
		assert.equal(cand.usernameFragment, 'ufrag1');

		assert.deepEqual(cand.toJSON(), {
			candidate: cand.candidate,
			sdpMid: 'audio',
			sdpMLineIndex: 1,
			usernameFragment: 'ufrag1',
		});
	} finally {
		await cleanup();
	}
});

test('VirtualRTCSessionDescription validates types and serializes toJSON', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		for (const type of ['offer', 'pranswer', 'answer', 'rollback']) {
			const desc = new mod.VirtualRTCSessionDescription({
				type,
				sdp: 'v=0\r\n',
			});
			assert.equal(desc.type, type);
			assert.equal(desc.sdp, 'v=0\r\n');
			assert.deepEqual(desc.toJSON(), { type, sdp: 'v=0\r\n' });
		}
		const noSdp = new mod.VirtualRTCSessionDescription({ type: 'rollback' });
		assert.equal(noSdp.sdp, '');

		assert.throws(() => new mod.VirtualRTCSessionDescription(null), TypeError);
		assert.throws(
			() => new mod.VirtualRTCSessionDescription({ type: 'bogus' }),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});
