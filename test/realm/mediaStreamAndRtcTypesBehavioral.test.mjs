import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualMediaStream,
				VirtualMediaStreamTrack,
				VirtualRTCSessionDescription,
				VirtualRTCIceCandidate,
			} from './src/realm/mdnWebAudioRtc.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebAudioRtc.ts MediaStream and RTC types behavioral', () => {
	test('VirtualMediaStream manages tracks, active transitions, filtering, and cloning', async () => {
		const { VirtualMediaStream, VirtualMediaStreamTrack } =
			await loadAudioRtc();

		const audio = new VirtualMediaStreamTrack({ kind: 'audio', label: 'mic' });
		const video = new VirtualMediaStreamTrack({ kind: 'video', label: 'cam' });
		const stream = new VirtualMediaStream();
		const events = [];
		for (const name of ['addtrack', 'removetrack', 'active', 'inactive']) {
			stream.addEventListener(name, (ev) => events.push(ev.type));
		}

		assert.equal(stream.active, false);
		stream.addTrack(audio);
		stream.addTrack(audio); // duplicate ignored
		stream.addTrack(video);
		assert.equal(stream.active, true);
		assert.equal(stream.getTracks().length, 2);
		assert.equal(stream.getAudioTracks().length, 1);
		assert.equal(stream.getVideoTracks().length, 1);
		assert.equal(stream.getTrackById(audio.id), audio);
		assert.equal(stream.getTrackById('missing'), null);

		const copy = stream.clone();
		assert.notEqual(copy.id, stream.id);
		assert.equal(copy.getTracks().length, 2);
		assert.notEqual(copy.getTracks()[0].id, audio.id);

		stream.removeTrack(audio);
		assert.equal(stream.active, true);
		stream.removeTrack(video);
		assert.equal(stream.active, false);
		assert.deepEqual(events, [
			'addtrack',
			'active',
			'addtrack',
			'removetrack',
			'removetrack',
			'inactive',
		]);
	});

	test('VirtualRTCSessionDescription and VirtualRTCIceCandidate validate input and parse candidate fields', async () => {
		const { VirtualRTCSessionDescription, VirtualRTCIceCandidate } =
			await loadAudioRtc();

		assert.throws(
			() => new VirtualRTCSessionDescription({ type: 'bogus' }),
			/Invalid RTCSdpType/,
		);
		const offer = new VirtualRTCSessionDescription({
			type: 'offer',
			sdp: 'v=0\r\n',
		});
		assert.deepEqual(offer.toJSON(), { type: 'offer', sdp: 'v=0\r\n' });

		const empty = new VirtualRTCIceCandidate();
		assert.equal(empty.candidate, '');
		assert.equal(empty.sdpMid, null);
		assert.throws(
			() =>
				new VirtualRTCIceCandidate({
					candidate: 'candidate:1 1 udp 100 127.0.0.1 9000 typ host',
					sdpMid: null,
					sdpMLineIndex: null,
				}),
			/cannot both be null/,
		);

		const cand = new VirtualRTCIceCandidate({
			candidate:
				'candidate:842163049 1 udp 1677729535 203.0.113.10 54321 typ srflx raddr 10.0.0.2 rport 4000',
			sdpMid: '0',
			sdpMLineIndex: 0,
			usernameFragment: 'ufrag',
		});
		assert.equal(cand.foundation, '842163049');
		assert.equal(cand.component, 'rtp');
		assert.equal(cand.protocol, 'udp');
		assert.equal(cand.address, '203.0.113.10');
		assert.equal(cand.port, 54321);
		assert.equal(cand.type, 'srflx');
		assert.equal(cand.relatedAddress, '10.0.0.2');
		assert.equal(cand.relatedPort, 4000);
		assert.equal(cand.usernameFragment, 'ufrag');
	});
});
