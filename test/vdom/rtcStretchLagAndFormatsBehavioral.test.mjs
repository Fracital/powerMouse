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

const { STRETCH_INPUT, expandLagOf } = await loadModule('src/rtc/stretch.ts');
const { parsePayloads, stackFormats } = await loadModule('src/rtc/formats.ts');

describe('src/rtc/stretch expandLagOf', () => {
	test('computes lags and finite stats on planar Float32Array input', () => {
		const input = new Float32Array(STRETCH_INPUT);
		for (let i = 0; i < input.length; i++) {
			input[i] = Math.sin((2 * Math.PI * 400 * i) / 48000) * 0.4;
		}
		const res = expandLagOf([input]);
		assert.equal(res.lags.length, 3);
		assert.ok(res.lags.every((l) => Number.isFinite(l) && l > 0));
		assert.ok(Number.isFinite(res.longest) && res.longest > 0);
		assert.ok(Number.isFinite(res.alike));
	});
});

describe('src/rtc/formats stackFormats and parsePayloads', () => {
	test('parses Opus rtpmap, fmtp, and extmap lines', () => {
		const sdp = [
			'v=0',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111',
			'a=rtpmap:111 opus/48000/2',
			'a=fmtp:111 minptime=10;useinbandfec=1',
			'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
		].join('\r\n');
		const fmt = stackFormats(sdp);
		assert.ok(fmt);
		assert.equal(fmt.codecs, '111,opus,48000,2,minptime=10;useinbandfec=1');
		assert.equal(fmt.exts, '1:urn:ietf:params:rtp-hdrext:ssrc-audio-level');
		const payloads = parsePayloads(fmt.codecs);
		assert.equal(payloads.length, 1);
		assert.equal(payloads[0].pt, 111);
		assert.equal(payloads[0].name, 'opus');
		assert.equal(payloads[0].clock, 48000);
		assert.equal(payloads[0].channels, 2);
		assert.equal(payloads[0].parameters.minptime, '10');
		assert.equal(payloads[0].parameters.useinbandfec, '1');
	});
});
