import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { Resampler } = await loadModule('src/rtc/resample.ts');
const { expandLagOf, stretch, STRETCH_INPUT } =
	await loadModule('src/rtc/stretch.ts');
const { stackFormats, parseParameters, parsePayloads } =
	await loadModule('src/rtc/formats.ts');

describe('src/rtc/resample, stretch, and formats behavioral', () => {
	test('Resampler converts 44.1 kHz stereo to 48 kHz and handles buffer growth', () => {
		const resampler = new Resampler(44100, 48000, 2);
		const framesIn = 441;
		const input = new Float32Array(framesIn * 2);
		for (let i = 0; i < framesIn; i++) {
			const s = Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5;
			input[i] = s;
			input[framesIn + i] = -s;
		}
		let totalOut = 0;
		for (let b = 0; b < 4; b++) {
			const res = resampler.push(input, framesIn);
			assert.equal(res.samples.length, res.frames * 2);
			assert.ok(res.frames > 450 && res.frames < 500);
			totalOut += res.frames;
		}
		assert.ok(totalOut > 1880 && totalOut < 1940);
		// Verify large push triggers internal plane growth cleanly.
		const big = new Float32Array(5000 * 2);
		const grown = resampler.push(big, 5000);
		assert.ok(grown.frames > 5400);
	});

	test('expandLagOf and stretch detect pitch period and accelerate/preempt periodic audio', () => {
		const history = new Float32Array(2048);
		for (let i = 0; i < history.length; i++) {
			history[i] = Math.sin((2 * Math.PI * 200 * i) / 48000) * 0.5;
		}
		const exp = expandLagOf(history);
		assert.ok(Math.abs(exp.lags[0] - 240) <= 2);
		assert.equal(exp.lags.length, 3);
		assert.ok(exp.alike > 0.95);

		// Too short returns null.
		assert.equal(
			stretch([history.subarray(0, 500)], 500, 'accelerate', 0, 0),
			null,
		);

		const sig = history.subarray(0, STRETCH_INPUT);
		const acc = stretch([sig], STRETCH_INPUT, 'accelerate', 0, 0);
		assert.ok(acc !== null);
		assert.ok(acc.change < 0);
		assert.equal(acc.length, STRETCH_INPUT + acc.change);

		const pre = stretch([sig], STRETCH_INPUT, 'preemptive', 200, 120);
		assert.ok(pre !== null);
		assert.ok(pre.change > 0);
		assert.equal(pre.length, STRETCH_INPUT + pre.change);

		// Preemptive with old >= length - overlap returns null.
		assert.equal(
			stretch([sig], STRETCH_INPUT, 'preemptive', STRETCH_INPUT - 10, 20),
			null,
		);
	});

	test('stackFormats, parseParameters, and parsePayloads parse SDP offers and dedupe', () => {
		assert.equal(
			stackFormats(
				'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
			),
			null,
		);
		const offer = [
			'v=0',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
			'a=rtpmap:111 opus/48000/2',
			'a=fmtp:111 minptime=10;useinbandfec=1',
			'a=rtpmap:0 PCMU/8000',
			'a=extmap:1/sendrecv urn:ietf:params:rtp-hdrext:ssrc-audio-level',
			'a=extmap:1 urn:duplicate-ignored',
			'',
		].join('\r\n');
		const fmt = stackFormats(offer);
		assert.deepEqual(fmt, {
			codecs: '111,opus,48000,2,minptime=10;useinbandfec=1|0,PCMU,8000,,',
			exts: '1:urn:ietf:params:rtp-hdrext:ssrc-audio-level',
		});

		const params = parseParameters('a=1; b = 2 ;bad');
		assert.equal(Object.getPrototypeOf(params), null);
		assert.equal(params.a, '1');
		assert.equal(params.b, '2');

		const payloads = parsePayloads(fmt.codecs + '|99,VP8,-1,0,x=1');
		assert.equal(payloads.length, 3);
		assert.equal(payloads[0].pt, 111);
		assert.equal(payloads[0].parameters.useinbandfec, '1');
		assert.equal(payloads[1].channels, 1);
		assert.equal(payloads[2].clock, 0);
		assert.equal(payloads[2].channels, 1);
	});
});
