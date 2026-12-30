import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAudioRtc() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualMediaStream,
				VirtualMediaStreamTrack,
				VirtualRTCRtpSender,
				VirtualRTCRtpReceiver,
				VirtualRTCTrackEvent,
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

describe('src/realm/mdnWebAudioRtc.ts RTP sender, receiver, and track event behavioral', () => {
	test('VirtualRTCRtpSender replaces matching tracks, merges parameters, manages streams, and reports stats', async () => {
		const { VirtualMediaStream, VirtualMediaStreamTrack, VirtualRTCRtpSender } =
			await loadAudioRtc();

		const audio1 = new VirtualMediaStreamTrack({ kind: 'audio', label: 'a1' });
		const audio2 = new VirtualMediaStreamTrack({ kind: 'audio', label: 'a2' });
		const video = new VirtualMediaStreamTrack({ kind: 'video', label: 'v1' });
		const s1 = new VirtualMediaStream([audio1]);
		const s2 = new VirtualMediaStream([audio2]);

		const sender = new VirtualRTCRtpSender(audio1, [s1]);
		assert.deepEqual(sender._getStreams(), [s1]);

		await assert.rejects(() => sender.replaceTrack(video), /kind must match/);
		await sender.replaceTrack(audio2);
		assert.equal(sender.track, audio2);

		await sender.setParameters({ encodings: [{ maxBitrate: 64000 }] });
		assert.deepEqual(sender.getParameters().encodings, [{ maxBitrate: 64000 }]);

		sender.setStreams(s2);
		assert.deepEqual(sender._getStreams(), [s2]);

		const stats = await sender.getStats();
		assert.equal(stats.get(`outbound-rtp-${audio2.id}`).kind, 'audio');

		await sender.replaceTrack(null);
		assert.equal((await sender.getStats()).size, 0);
	});

	test('VirtualRTCRtpReceiver and VirtualRTCTrackEvent expose parameters, stats, and cloned stream list', async () => {
		const {
			VirtualMediaStream,
			VirtualMediaStreamTrack,
			VirtualRTCRtpReceiver,
			VirtualRTCTrackEvent,
		} = await loadAudioRtc();

		const track = new VirtualMediaStreamTrack({ kind: 'video', label: 'cam' });
		const stream = new VirtualMediaStream([track]);
		const receiver = new VirtualRTCRtpReceiver(track);

		assert.equal(receiver.track, track);
		assert.equal(receiver.getParameters().rtcp.cname, 'virtual-remote-cname');
		assert.deepEqual(receiver.getContributingSources(), []);
		assert.deepEqual(receiver.getSynchronizationSources(), []);

		const stats = await receiver.getStats();
		assert.equal(stats.get(`inbound-rtp-${track.id}`).type, 'inbound-rtp');

		const streamsInput = [stream];
		const ev = new VirtualRTCTrackEvent('track', {
			receiver,
			track,
			streams: streamsInput,
		});
		streamsInput.push(new VirtualMediaStream());
		assert.equal(ev.type, 'track');
		assert.equal(ev.receiver, receiver);
		assert.equal(ev.track, track);
		assert.equal(ev.streams.length, 1);
		assert.equal(ev.streams[0], stream);
	});
});
