import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w480-beh-'));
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

test('VirtualRTCIceCandidate validates sdpMid/sdpMLineIndex, masks index, and parses attributes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const empty = new mod.VirtualRTCIceCandidate(null);
		assert.equal(empty.candidate, '');
		assert.equal(empty.sdpMid, null);
		assert.equal(empty.sdpMLineIndex, null);
		assert.equal(empty.foundation, null);

		assert.throws(
			() =>
				new mod.VirtualRTCIceCandidate({
					candidate: 'candidate:1 1 UDP 1 127.0.0.1 9 typ host',
					sdpMid: null,
					sdpMLineIndex: null,
				}),
			TypeError,
		);

		const nanIdx = new mod.VirtualRTCIceCandidate({
			candidate: '',
			sdpMLineIndex: NaN,
		});
		assert.equal(nanIdx.sdpMLineIndex, 0);

		const parsed = new mod.VirtualRTCIceCandidate({
			candidate:
				'candidate:f1 2 TCP 12345 192.0.2.1 443 typ relay raddr 10.0.0.1 rport 5000 tcptype passive',
			sdpMid: 'audio',
			sdpMLineIndex: 0x10003,
			usernameFragment: 'ufrag1',
		});
		assert.equal(parsed.sdpMid, 'audio');
		assert.equal(parsed.sdpMLineIndex, 3);
		assert.equal(parsed.usernameFragment, 'ufrag1');
		assert.equal(parsed.foundation, 'f1');
		assert.equal(parsed.component, 'rtcp');
		assert.equal(parsed.protocol, 'tcp');
		assert.equal(parsed.priority, 12345);
		assert.equal(parsed.address, '192.0.2.1');
		assert.equal(parsed.port, 443);
		assert.equal(parsed.type, 'relay');
		assert.equal(parsed.relatedAddress, '10.0.0.1');
		assert.equal(parsed.relatedPort, 5000);
		assert.equal(parsed.tcpType, 'passive');
		assert.deepEqual(parsed.toJSON(), {
			candidate: parsed.candidate,
			sdpMid: 'audio',
			sdpMLineIndex: 3,
			usernameFragment: 'ufrag1',
		});

		const badOpts = new mod.VirtualRTCIceCandidate({
			candidate:
				'candidate:f2 9 SCTP nope 192.0.2.2 bad typ unknown rport bad tcptype invalid',
			sdpMid: '0',
		});
		assert.equal(badOpts.component, null);
		assert.equal(badOpts.protocol, null);
		assert.equal(badOpts.priority, null);
		assert.equal(badOpts.port, null);
		assert.equal(badOpts.type, null);
		assert.equal(badOpts.relatedPort, null);
		assert.equal(badOpts.tcpType, null);
	} finally {
		await cleanup();
	}
});
