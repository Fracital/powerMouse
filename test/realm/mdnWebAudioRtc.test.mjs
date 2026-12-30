import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-mdn-audiortc-test-'));
	const outFile = join(tempDir, 'mdnWebAudioRtc.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnWebAudioRtc.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function waitMicrotasks(count = 6) {
	let p = Promise.resolve();
	for (let i = 0; i < count; i++) {
		p = p.then(() => {});
	}
	return p;
}

describe('MDN WebAudio and WebRTC/Media module isolation', () => {
	test('importing mdnWebAudioRtc has zero host global side effects', () => {
		assert.equal(typeof mod.VirtualAudioParam, 'function');
		assert.equal(typeof mod.VirtualAudioContext, 'function');
		assert.equal(typeof mod.VirtualOfflineAudioContext, 'function');
		assert.equal(typeof mod.VirtualRTCPeerConnection, 'function');
		assert.equal(typeof mod.VirtualMediaStream, 'function');
		assert.equal(typeof mod.VirtualMediaRecorder, 'function');
		assert.equal('VirtualAudioContext' in globalThis, false);
		assert.equal('VirtualRTCPeerConnection' in globalThis, false);
		assert.equal('VirtualMediaRecorder' in globalThis, false);
	});
});

describe('VirtualOfflineAudioContext DSP rendering', () => {
	test('renders oscillator -> gain -> destination into real Float32Array samples', async () => {
		const sampleRate = 8000;
		const length = 1024;
		const ctx = new mod.VirtualOfflineAudioContext(2, length, sampleRate);
		assert.equal(ctx.state, 'suspended');
		assert.equal(ctx.length, length);
		assert.equal(ctx.sampleRate, sampleRate);

		const osc = ctx.createOscillator();
		osc.type = 'sine';
		osc.frequency.value = 250;

		const gain = ctx.createGain();
		gain.gain.value = 0.5;

		osc.connect(gain);
		gain.connect(ctx.destination);

		let endedFired = false;
		osc.onended = () => {
			endedFired = true;
		};
		osc.start(0);
		osc.stop(0.1);

		let completeBuffer = null;
		ctx.oncomplete = (ev) => {
			completeBuffer = ev.renderedBuffer;
		};

		const rendered = await ctx.startRendering();
		assert.equal(rendered, completeBuffer);
		assert.equal(ctx.state, 'closed');
		assert.equal(endedFired, true);
		assert.equal(rendered.numberOfChannels, 2);
		assert.equal(rendered.length, length);
		assert.equal(rendered.sampleRate, sampleRate);

		const ch0 = rendered.getChannelData(0);
		const ch1 = rendered.getChannelData(1);
		assert.ok(ch0 instanceof Float32Array);

		// Sample at index 8: 250 Hz at 8000 Hz is 32 samples per cycle -> pi/2 peak at sample 8
		assert.ok(Math.abs(ch0[0]) < 1e-6);
		assert.ok(Math.abs(ch0[8] - 0.5) < 1e-4);
		assert.ok(Math.abs(ch0[16]) < 1e-4);
		assert.ok(Math.abs(ch0[24] + 0.5) < 1e-4);
		assert.equal(ch0[8], ch1[8]);

		// After stop(0.1) = sample 800, output must be silent
		assert.equal(ch0[850], 0);
		assert.equal(ch0[1000], 0);

		await assert.rejects(() => ctx.startRendering(), {
			name: 'InvalidStateError',
		});
	});

	test('supports AudioParam linearRamp, exponentialRamp, setValueCurve, and cancelAndHold', async () => {
		const sampleRate = 4000;
		const ctx = new mod.VirtualOfflineAudioContext({
			numberOfChannels: 1,
			length: 4000,
			sampleRate,
		});

		const srcBuf = ctx.createBuffer(1, 4000, sampleRate);
		srcBuf.getChannelData(0).fill(1.0);
		const src = ctx.createBufferSource();
		src.buffer = srcBuf;

		const gain = ctx.createGain();
		gain.gain.setValueAtTime(0.2, 0);
		gain.gain.linearRampToValueAtTime(1.0, 0.4);
		gain.gain.setValueCurveAtTime([1.0, 0.5, 0.0], 0.5, 0.5);
		gain.gain.cancelAndHoldAtTime(0.75);

		src.connect(gain);
		gain.connect(ctx.destination);
		src.start(0);

		const out = await ctx.startRendering();
		const data = out.getChannelData(0);

		assert.ok(Math.abs(data[0] - 0.2) < 1e-4);
		assert.ok(Math.abs(data[800] - 0.6) < 1e-3);
		assert.ok(Math.abs(data[1600] - 1.0) < 1e-4);
		assert.ok(Math.abs(data[3000] - 0.5) < 1e-2);
		assert.ok(Math.abs(data[3800] - 0.5) < 1e-2);

		assert.throws(() => gain.gain.setValueAtTime(NaN, 0), TypeError);
		assert.throws(
			() => gain.gain.linearRampToValueAtTime(Infinity, 0.5),
			TypeError,
		);
		assert.throws(() => gain.gain.setTargetAtTime(NaN, 0, 0.1), TypeError);
		assert.throws(
			() => gain.gain.setValueCurveAtTime([0, NaN], 0, 0.5),
			TypeError,
		);
		assert.equal(srcBuf.getChannelData(NaN).length, 4000);
		assert.equal(srcBuf.getChannelData(Infinity).length, 4000);
		assert.equal(srcBuf.getChannelData(0.9).length, 4000);
		const tmp = new Float32Array(2);
		srcBuf.copyToChannel(new Float32Array([0.25, 0.75]), 0, NaN);
		srcBuf.copyFromChannel(tmp, 0, Infinity);
		assert.equal(tmp[0], 0.25);
		assert.equal(tmp[1], 0.75);
		assert.throws(() => src.connect(gain, NaN), { name: 'IndexSizeError' });
		assert.throws(() => src.connect(gain, 0, NaN), { name: 'IndexSizeError' });
		assert.throws(() => src.disconnect(NaN), { name: 'IndexSizeError' });
	});

	test('supports square, sawtooth, triangle, and custom PeriodicWave oscillators', async () => {
		const sampleRate = 4000;
		const ctx = new mod.VirtualOfflineAudioContext(1, 128, sampleRate);

		const osc = ctx.createOscillator();
		const wave = ctx.createPeriodicWave([0, 0], [0, 1]);
		osc.setPeriodicWave(wave);
		assert.equal(osc.type, 'custom');
		osc.frequency.value = 100;
		osc.connect(ctx.destination);
		osc.start(0);

		const rendered = await ctx.startRendering();
		const ch0 = rendered.getChannelData(0);
		// 100 Hz at 4000 Hz -> 40 samples/cycle, quarter cycle at sample 10
		assert.ok(Math.abs(ch0[10] - 1.0) < 1e-4);
	});

	test('BiquadFilterNode attenuates high frequencies in lowpass mode and computes frequency response', async () => {
		const sampleRate = 16000;
		const length = 2048;

		async function renderToneRms(freqHz) {
			const ctx = new mod.VirtualOfflineAudioContext(1, length, sampleRate);
			const osc = ctx.createOscillator();
			osc.frequency.value = freqHz;
			const filter = ctx.createBiquadFilter();
			filter.type = 'lowpass';
			filter.frequency.value = 500;
			filter.Q.value = 0.707;
			osc.connect(filter);
			filter.connect(ctx.destination);
			osc.start(0);
			const buf = await ctx.startRendering();
			const ch = buf.getChannelData(0);
			let sumSq = 0;
			for (let i = 512; i < length; i++) {
				sumSq += ch[i] * ch[i];
			}
			return Math.sqrt(sumSq / (length - 512));
		}

		const lowRms = await renderToneRms(100);
		const highRms = await renderToneRms(4000);
		assert.ok(lowRms > 0.5, `expected lowRms > 0.5, got ${lowRms}`);
		assert.ok(highRms < 0.05, `expected highRms < 0.05, got ${highRms}`);

		const ctx = new mod.VirtualAudioContext({ sampleRate });
		const filter = ctx.createBiquadFilter();
		filter.type = 'lowpass';
		filter.frequency.value = 500;
		const freqs = new Float32Array([100, 500, 4000]);
		const mags = new Float32Array(3);
		const phases = new Float32Array(3);
		filter.getFrequencyResponse(freqs, mags, phases);
		assert.ok(mags[0] > 0.9);
		assert.ok(mags[2] < 0.05);
	});
});

describe('VirtualAnalyserNode frequency and time-domain reads', () => {
	test('detects peak frequency bin and time-domain waveform from rendered sine wave', async () => {
		const sampleRate = 16384;
		const fftSize = 1024;
		const targetBin = 32;
		const targetFreq = (targetBin * sampleRate) / fftSize; // 512 Hz

		const ctx = new mod.VirtualOfflineAudioContext(1, fftSize, sampleRate);
		const osc = ctx.createOscillator();
		osc.type = 'sine';
		osc.frequency.value = targetFreq;

		const analyser = ctx.createAnalyser();
		analyser.fftSize = fftSize;
		analyser.smoothingTimeConstant = 0;
		assert.equal(analyser.frequencyBinCount, fftSize / 2);

		osc.connect(analyser);
		analyser.connect(ctx.destination);
		osc.start(0);

		await ctx.startRendering();

		const floatTime = new Float32Array(fftSize);
		analyser.getFloatTimeDomainData(floatTime);
		assert.ok(Math.abs(floatTime[0]) < 1e-5);
		assert.ok(Math.abs(floatTime[8] - 1.0) < 1e-3);

		const byteTime = new Uint8Array(fftSize);
		analyser.getByteTimeDomainData(byteTime);
		assert.equal(byteTime[0], 128);
		assert.ok(byteTime[8] >= 250);

		const floatFreq = new Float32Array(analyser.frequencyBinCount);
		analyser.getFloatFrequencyData(floatFreq);

		let peakBin = 0;
		let peakDb = -Infinity;
		for (let i = 0; i < floatFreq.length; i++) {
			if (floatFreq[i] > peakDb) {
				peakDb = floatFreq[i];
				peakBin = i;
			}
		}
		assert.equal(peakBin, targetBin);
		assert.ok(peakDb > -20, `expected peakDb > -20, got ${peakDb}`);

		const byteFreq = new Uint8Array(analyser.frequencyBinCount);
		analyser.getByteFrequencyData(byteFreq);
		assert.ok(byteFreq[targetBin] > 200);
		assert.ok(byteFreq[targetBin] > byteFreq[0] + 100);
	});

	test('validates fftSize, decibel bounds, and smoothingTimeConstant', () => {
		const ctx = new mod.VirtualAudioContext();
		const analyser = ctx.createAnalyser();
		assert.throws(
			() => {
				analyser.fftSize = 100;
			},
			{ name: 'IndexSizeError' },
		);
		assert.throws(
			() => {
				analyser.minDecibels = -10;
			},
			{ name: 'IndexSizeError' },
		);
		assert.throws(
			() => {
				analyser.smoothingTimeConstant = 1.5;
			},
			{ name: 'IndexSizeError' },
		);
	});
});

describe('VirtualAudioContext lifecycle and WAV decodeAudioData', () => {
	test('manages state transitions and decodes 16-bit PCM WAV buffers', async () => {
		const ctx = new mod.VirtualAudioContext({ sampleRate: 48000 });
		const states = [];
		ctx.addEventListener('statechange', () => states.push(ctx.state));

		assert.equal(ctx.state, 'running');
		await ctx.suspend();
		assert.equal(ctx.state, 'suspended');
		await ctx.resume();
		assert.equal(ctx.state, 'running');
		ctx.advanceTime(0.25);
		assert.equal(ctx.getOutputTimestamp().contextTime, 0.25);

		// Build a 4-sample 16-bit mono PCM WAV buffer
		const wav = new ArrayBuffer(44 + 8);
		const view = new DataView(wav);
		const writeStr = (off, str) => {
			for (let i = 0; i < str.length; i++)
				view.setUint8(off + i, str.charCodeAt(i));
		};
		writeStr(0, 'RIFF');
		view.setUint32(4, 36 + 8, true);
		writeStr(8, 'WAVE');
		writeStr(12, 'fmt ');
		view.setUint32(16, 16, true);
		view.setUint16(20, 1, true);
		view.setUint16(22, 1, true);
		view.setUint32(24, 8000, true);
		view.setUint32(28, 16000, true);
		view.setUint16(32, 2, true);
		view.setUint16(34, 16, true);
		writeStr(36, 'data');
		view.setUint32(40, 8, true);
		view.setInt16(44, 0, true);
		view.setInt16(46, 16384, true);
		view.setInt16(48, -16384, true);
		view.setInt16(50, 32767, true);

		const decoded = await ctx.decodeAudioData(wav);
		assert.equal(decoded.numberOfChannels, 1);
		assert.equal(decoded.sampleRate, 8000);
		assert.equal(decoded.length, 4);
		assert.ok(Math.abs(decoded.getChannelData(0)[1] - 0.5) < 1e-4);
		assert.ok(Math.abs(decoded.getChannelData(0)[2] + 0.5) < 1e-4);

		await ctx.close();
		assert.equal(ctx.state, 'closed');
		assert.deepEqual(states, ['suspended', 'running', 'closed']);
	});
});

describe('VirtualRTCPeerConnection offer/answer, DataChannel, ICE, and tracks', () => {
	test('completes offer/answer handshake, exchanges DataChannel messages, and delivers tracks', async () => {
		const signalingContext = new mod.VirtualRTCSignalingContext();
		const pc1 = new mod.VirtualRTCPeerConnection({ signalingContext });
		const pc2 = new mod.VirtualRTCPeerConnection({ signalingContext });

		const pc1Ice = [];
		pc1.onicecandidate = (ev) => pc1Ice.push(ev.candidate);

		const remoteChannels = [];
		pc2.ondatachannel = (ev) => remoteChannels.push(ev.channel);

		const remoteTrackEvents = [];
		pc2.ontrack = (ev) => remoteTrackEvents.push(ev);

		const audioTrack = new mod.VirtualMediaStreamTrack({
			kind: 'audio',
			label: 'Mic 1',
		});
		const localStream = new mod.VirtualMediaStream([audioTrack]);
		const sender = pc1.addTrack(audioTrack, localStream);
		assert.equal(pc1.getSenders().length, 1);
		assert.equal(pc1.getSenders()[0], sender);

		const dc1 = pc1.createDataChannel('chat', { protocol: 'json' });
		assert.equal(dc1.label, 'chat');
		assert.equal(dc1.protocol, 'json');
		assert.equal(dc1.readyState, 'connecting');

		let dc1Opened = false;
		dc1.onopen = () => {
			dc1Opened = true;
		};

		const offer = await pc1.createOffer();
		assert.equal(offer.type, 'offer');
		assert.ok(offer.sdp.includes('v=0'));
		assert.deepEqual(offer.toJSON(), { type: 'offer', sdp: offer.sdp });

		await pc1.setLocalDescription(offer);
		assert.equal(pc1.signalingState, 'have-local-offer');

		await pc2.setRemoteDescription(offer);
		assert.equal(pc2.signalingState, 'have-remote-offer');

		const answer = await pc2.createAnswer();
		assert.equal(answer.type, 'answer');
		await pc2.setLocalDescription(answer);
		assert.equal(pc2.signalingState, 'stable');

		await pc1.setRemoteDescription(answer);
		assert.equal(pc1.signalingState, 'stable');

		await waitMicrotasks();

		assert.equal(pc1.connectionState, 'connected');
		assert.equal(pc2.connectionState, 'connected');
		assert.equal(pc1.iceGatheringState, 'complete');
		assert.ok(pc1Ice.length >= 2);
		assert.equal(pc1Ice[0].type, 'host');
		assert.equal(pc1Ice[0].protocol, 'udp');
		assert.equal(pc1Ice[0].port, 54400);
		assert.equal(pc1Ice[pc1Ice.length - 1], null);

		await pc2.addIceCandidate(pc1Ice[0]);

		assert.equal(dc1Opened, true);
		assert.equal(dc1.readyState, 'open');
		assert.equal(remoteChannels.length, 1);

		const dc2 = remoteChannels[0];
		assert.equal(dc2.label, 'chat');
		assert.equal(dc2.readyState, 'open');

		const receivedOnPc2 = [];
		const receivedOnPc1 = [];
		dc2.onmessage = (ev) => receivedOnPc2.push(ev.data);
		dc1.onmessage = (ev) => receivedOnPc1.push(ev.data);

		dc1.send('hello from pc1');
		dc2.send(new Uint8Array([1, 2, 3, 4]));
		await waitMicrotasks();

		assert.deepEqual(receivedOnPc2, ['hello from pc1']);
		assert.equal(receivedOnPc1.length, 1);
		assert.ok(receivedOnPc1[0] instanceof ArrayBuffer);
		assert.deepEqual([...new Uint8Array(receivedOnPc1[0])], [1, 2, 3, 4]);

		assert.equal(remoteTrackEvents.length, 1);
		assert.equal(remoteTrackEvents[0].track.kind, 'audio');
		assert.equal(pc2.getReceivers().length, 1);

		const stats = await pc1.getStats();
		assert.ok(stats instanceof Map);
		assert.ok(stats.has('peer-connection'));

		let dc2Closed = false;
		dc2.onclose = () => {
			dc2Closed = true;
		};
		dc1.close();
		assert.equal(dc1.readyState, 'closed');
		assert.equal(dc2.readyState, 'closed');
		assert.equal(dc2Closed, true);

		pc1.close();
		pc2.close();
		assert.equal(pc1.signalingState, 'closed');
		assert.equal(pc2.connectionState, 'closed');
	});

	test('VirtualRTCIceCandidate parses candidate attributes and serializes with toJSON', () => {
		const cand = new mod.VirtualRTCIceCandidate({
			candidate:
				'candidate:842163049 1 udp 1677729535 203.0.113.10 51234 typ srflx raddr 10.0.0.2 rport 51234',
			sdpMid: '0',
			sdpMLineIndex: 0,
			usernameFragment: 'abcd',
		});
		assert.equal(cand.foundation, '842163049');
		assert.equal(cand.component, 'rtp');
		assert.equal(cand.protocol, 'udp');
		assert.equal(cand.priority, 1677729535);
		assert.equal(cand.address, '203.0.113.10');
		assert.equal(cand.port, 51234);
		assert.equal(cand.type, 'srflx');
		assert.equal(cand.relatedAddress, '10.0.0.2');
		assert.equal(cand.relatedPort, 51234);
		assert.equal(cand.toJSON().usernameFragment, 'abcd');
	});
});

describe('VirtualMediaStream and VirtualMediaStreamTrack cloning', () => {
	test('clones tracks and streams with independent IDs and readyState lifecycles', async () => {
		const audio = new mod.VirtualMediaStreamTrack({
			kind: 'audio',
			label: 'Built-in Mic',
		});
		const video = new mod.VirtualMediaStreamTrack({
			kind: 'video',
			label: 'Virtual Cam',
		});
		await video.applyConstraints({ width: 1920, height: 1080 });
		assert.equal(video.getSettings().width, 1920);
		assert.equal(video.getConstraints().height, 1080);

		const stream = new mod.VirtualMediaStream();
		const events = [];
		stream.onaddtrack = (ev) => events.push(`add:${ev.track.kind}`);
		stream.onremovetrack = (ev) => events.push(`remove:${ev.track.kind}`);
		stream.onactive = () => events.push('active');
		stream.oninactive = () => events.push('inactive');

		assert.equal(stream.active, false);
		stream.addTrack(audio);
		stream.addTrack(video);
		assert.equal(stream.active, true);
		assert.equal(stream.getTracks().length, 2);
		assert.equal(stream.getAudioTracks().length, 1);
		assert.equal(stream.getVideoTracks().length, 1);
		assert.equal(stream.getTrackById(audio.id), audio);

		const clonedStream = stream.clone();
		assert.notEqual(clonedStream.id, stream.id);
		assert.equal(clonedStream.getTracks().length, 2);
		assert.notEqual(clonedStream.getAudioTracks()[0].id, audio.id);
		assert.notEqual(clonedStream.getVideoTracks()[0].id, video.id);

		// Stopping original tracks does not stop cloned tracks
		audio.stop();
		assert.equal(audio.readyState, 'ended');
		assert.equal(clonedStream.getAudioTracks()[0].readyState, 'live');

		stream.removeTrack(audio);
		stream.removeTrack(video);
		assert.equal(stream.active, false);
		assert.deepEqual(events, [
			'add:audio',
			'active',
			'add:video',
			'remove:audio',
			'remove:video',
			'inactive',
		]);
	});
});

describe('VirtualMediaRecorder lifecycle', () => {
	test('supports start, requestData, pause, resume, stop, and isTypeSupported', async () => {
		assert.equal(mod.VirtualMediaRecorder.isTypeSupported('audio/webm'), true);
		assert.equal(
			mod.VirtualMediaRecorder.isTypeSupported('video/webm; codecs=vp9,opus'),
			true,
		);
		assert.equal(mod.VirtualMediaRecorder.isTypeSupported('text/plain'), false);

		const stream = new mod.VirtualMediaStream([
			new mod.VirtualMediaStreamTrack({ kind: 'video' }),
		]);

		assert.throws(
			() => new mod.VirtualMediaRecorder(stream, { mimeType: 'text/plain' }),
			{ name: 'NotSupportedError' },
		);

		const recorder = new mod.VirtualMediaRecorder(stream, {
			mimeType: 'video/webm',
			videoBitsPerSecond: 1500000,
		});
		assert.equal(recorder.state, 'inactive');
		assert.equal(recorder.mimeType, 'video/webm');
		assert.equal(recorder.videoBitsPerSecond, 1500000);

		const log = [];
		const chunks = [];
		recorder.onstart = () => log.push('start');
		recorder.onpause = () => log.push('pause');
		recorder.onresume = () => log.push('resume');
		recorder.onstop = () => log.push('stop');
		recorder.ondataavailable = (ev) => {
			log.push('dataavailable');
			chunks.push(ev.data);
		};

		assert.throws(() => recorder.stop(), { name: 'InvalidStateError' });

		recorder.start();
		assert.equal(recorder.state, 'recording');
		recorder.requestData();
		recorder.pause();
		assert.equal(recorder.state, 'paused');
		recorder.resume();
		assert.equal(recorder.state, 'recording');
		recorder.stop();
		assert.equal(recorder.state, 'inactive');

		assert.deepEqual(log, [
			'start',
			'dataavailable',
			'pause',
			'resume',
			'dataavailable',
			'stop',
		]);
		assert.equal(chunks.length, 2);
		assert.ok(chunks[0].size > 0);
		assert.equal(chunks[0].type, 'video/webm');
		const text = await chunks[0].text();
		assert.ok(text.includes('stomp-media-chunk:1:video/webm:1'));
		const ab = await chunks[1].arrayBuffer();
		assert.equal(ab.byteLength, chunks[1].size);
	});

	test('WebAudio and WebRTC constructors accept null options dicts', async () => {
		const ctx = new mod.VirtualAudioContext(null);
		const gain = new mod.VirtualGainNode(ctx, null);
		const osc = new mod.VirtualOscillatorNode(ctx, null);
		assert.equal(gain.gain.value, 1);
		assert.equal(osc.type, 'sine');
		const cand = new mod.VirtualRTCIceCandidate(null);
		assert.equal(cand.candidate, '');
		const pc = new mod.VirtualRTCPeerConnection();
		const dc = pc.createDataChannel('null-opts', null);
		assert.equal(dc.label, 'null-opts');
		const stream = new mod.VirtualMediaStream();
		const recorder = new mod.VirtualMediaRecorder(stream, null);
		assert.equal(recorder.state, 'inactive');
		pc.close();
		await ctx.close();
	});

	test('coerces remaining WebAudio and WebRTC options once and guards non-finite values', async () => {
		const ctx = new mod.VirtualAudioContext({ sampleRate: '48000' });
		assert.equal(ctx.sampleRate, 48000);
		await ctx.close();

		const offline = new mod.VirtualOfflineAudioContext({
			numberOfChannels: '2',
			length: '128',
			sampleRate: '44100',
		});
		assert.equal(offline.length, 128);
		assert.equal(offline.sampleRate, 44100);
		await offline.suspend('0.5');
		assert.equal(offline.state, 'suspended');
		await assert.rejects(
			() => offline.suspend('not-a-number'),
			(err) => err.name === 'InvalidStateError',
		);

		let sdpMidReads = 0;
		let sdpMLineReads = 0;
		const cand = new mod.VirtualRTCIceCandidate({
			candidate: '',
			get sdpMid() {
				sdpMidReads += 1;
				return 0;
			},
			get sdpMLineIndex() {
				sdpMLineReads += 1;
				return '2';
			},
			usernameFragment: 42,
		});
		assert.equal(sdpMidReads, 1);
		assert.equal(sdpMLineReads, 1);
		assert.equal(cand.sdpMid, '0');
		assert.equal(cand.sdpMLineIndex, 2);
		assert.equal(cand.usernameFragment, '42');

		const nanCand = new mod.VirtualRTCIceCandidate({
			candidate: '',
			sdpMid: 'audio',
			sdpMLineIndex: Number.NaN,
		});
		assert.equal(nanCand.sdpMLineIndex, 0);

		const dc = new mod.VirtualRTCDataChannel('coerced', {
			ordered: 0,
			protocol: 123,
			maxPacketLifeTime: Number.NaN,
			maxRetransmits: '3',
			id: Number.POSITIVE_INFINITY,
		});
		assert.equal(dc.ordered, false);
		assert.equal(dc.protocol, '123');
		assert.equal(dc.maxPacketLifeTime, null);
		assert.equal(dc.maxRetransmits, 3);
		assert.equal(dc.id, null);

		const stream = new mod.VirtualMediaStream();
		let mimeCalls = 0;
		assert.throws(
			() =>
				new mod.VirtualMediaRecorder(stream, {
					mimeType: {
						toString() {
							mimeCalls += 1;
							return 'audio/invalid';
						},
					},
				}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.equal(mimeCalls, 1);

		const rec = new mod.VirtualMediaRecorder(stream, {
			audioBitsPerSecond: Number.NaN,
			videoBitsPerSecond: -5,
		});
		assert.equal(rec.audioBitsPerSecond, 128000);
		assert.equal(rec.videoBitsPerSecond, 2500000);
	});

	test('PeriodicWave, GainNode, and MediaStreamTrack handle null dicts and single coercion', async () => {
		const ctx = new mod.VirtualAudioContext();
		const wave = new mod.VirtualPeriodicWave(ctx, null);
		assert.equal(wave._real.length, 2);
		assert.equal(wave._imag.length, 2);
		assert.equal(wave._disableNormalization, false);

		let gainReads = 0;
		const gain = new mod.VirtualGainNode(ctx, {
			get gain() {
				gainReads += 1;
				return '0.5';
			},
		});
		assert.equal(gainReads, 1);
		assert.equal(gain.gain.value, 0.5);

		const nanGain = new mod.VirtualGainNode(ctx, { gain: Number.NaN });
		assert.equal(nanGain.gain.value, 1);

		const nullTrack = new mod.VirtualMediaStreamTrack(null);
		assert.equal(nullTrack.kind, 'audio');
		assert.equal(nullTrack.enabled, true);
		await nullTrack.applyConstraints(null);
		assert.deepEqual(nullTrack.getConstraints(), {});

		const coercedTrack = new mod.VirtualMediaStreamTrack({
			id: 99,
			label: 123,
			enabled: 0,
			muted: 1,
			contentHint: 456,
		});
		assert.equal(coercedTrack.id, '99');
		assert.equal(coercedTrack.label, '123');
		assert.equal(coercedTrack.enabled, false);
		assert.equal(coercedTrack.muted, true);
		assert.equal(coercedTrack.contentHint, '456');
		await ctx.close();
	});

	test('StereoPannerNode, OscillatorNode, BiquadFilterNode, and RTCSessionDescription coerce options once', async () => {
		const ctx = new mod.VirtualAudioContext();
		let panReads = 0;
		const panner = new mod.VirtualStereoPannerNode(ctx, {
			get pan() {
				panReads += 1;
				return '0.25';
			},
		});
		assert.equal(panReads, 1);
		assert.equal(panner.pan.value, 0.25);

		const nanPanner = new mod.VirtualStereoPannerNode(ctx, { pan: Number.NaN });
		assert.equal(nanPanner.pan.value, 0);

		const osc = new mod.VirtualOscillatorNode(ctx, {
			frequency: Number.NaN,
			detune: '12',
		});
		assert.equal(osc.frequency.value, 440);
		assert.equal(osc.detune.value, 12);

		const biquad = new mod.VirtualBiquadFilterNode(ctx, {
			frequency: '800',
			detune: Number.POSITIVE_INFINITY,
			Q: Number.NaN,
			gain: '-3.5',
		});
		assert.equal(biquad.frequency.value, 800);
		assert.equal(biquad.detune.value, 0);
		assert.equal(biquad.Q.value, 1);
		assert.equal(biquad.gain.value, -3.5);

		let sdpReads = 0;
		const desc = new mod.VirtualRTCSessionDescription({
			type: 'offer',
			get sdp() {
				sdpReads += 1;
				return 123;
			},
		});
		assert.equal(sdpReads, 1);
		assert.equal(desc.sdp, '123');
		await ctx.close();
	});

	test('RTCPeerConnection.addIceCandidate reads candidate once and validates before skipping empty', async () => {
		const pc = new mod.VirtualRTCPeerConnection();
		const offer = await pc.createOffer();
		await pc.setRemoteDescription(offer);
		pc.setConfiguration(null);

		let candReads = 0;
		await pc.addIceCandidate({
			get candidate() {
				candReads += 1;
				return 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host';
			},
			sdpMid: '0',
			sdpMLineIndex: 0,
		});
		assert.equal(candReads, 1);

		await assert.rejects(
			() =>
				pc.addIceCandidate({
					candidate: '',
					sdpMid: null,
					sdpMLineIndex: null,
				}),
			TypeError,
		);
		pc.close();

		const ev = new mod.VirtualAudioRtcEvent('ping', null);
		assert.equal(ev.bubbles, false);
		const iceEv = new mod.VirtualRTCPeerConnectionIceEvent(
			'icecandidate',
			null,
		);
		assert.equal(iceEv.candidate, null);
	});
});
