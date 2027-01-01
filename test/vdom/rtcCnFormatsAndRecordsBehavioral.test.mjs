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

const cn = await loadModule('src/rtc/cn.ts');
const formats = await loadModule('src/rtc/formats.ts');
const records = await loadModule('src/rtc/records.ts');

describe('src/rtc/cn', () => {
	test('parseNoise and ComfortNoise decode RFC 3389 packets and generate bounded noise', () => {
		assert.equal(cn.parseNoise(new Uint8Array(0)), null);
		const bytes = new Uint8Array(20);
		bytes[0] = 0x80 | 50; // high bit masked, level = 50
		bytes[1] = 255; // (255 - 127) / 128 = 1.0
		const desc = cn.parseNoise(bytes);
		assert.ok(desc);
		assert.equal(desc.level, 50);
		assert.equal(desc.reflections.length, 12);
		assert.equal(desc.reflections[0], 1);

		const gen = new cn.ComfortNoise(8000);
		assert.equal(gen.active, false);
		assert.equal(
			gen.make(80).every((v) => v === 0),
			true,
		);

		gen.update({ level: 30, reflections: [0.1, -0.05] });
		assert.equal(gen.active, true);
		const out = gen.make(160);
		let sumSq = 0;
		for (const s of out) {
			assert.ok(s >= -1 && s <= 1);
			sumSq += s * s;
		}
		assert.ok(Math.sqrt(sumSq / out.length) > 0);
		gen.stop();
		assert.equal(gen.active, false);
	});
});

describe('src/rtc/formats', () => {
	test('stackFormats and parsePayloads parse codecs, extmaps, and null-proto fmtp params', () => {
		assert.equal(formats.stackFormats('v=0\r\n'), null);
		const sdp = [
			'v=0',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
			'a=rtpmap:111 opus/48000/2',
			'a=fmtp:111 minptime=10;useinbandfec=1',
			'a=rtpmap:0 PCMU/8000',
			'a=extmap:1/sendonly urn:ietf:params:rtp-hdrext:ssrc-audio-level',
		].join('\r\n');
		const fmt = formats.stackFormats(sdp);
		assert.ok(fmt);
		assert.equal(fmt.exts, '1:urn:ietf:params:rtp-hdrext:ssrc-audio-level');

		const payloads = formats.parsePayloads(fmt.codecs);
		assert.equal(payloads.length, 2);
		assert.equal(payloads[0].pt, 111);
		assert.equal(payloads[0].name, 'opus');
		assert.equal(payloads[0].clock, 48000);
		assert.equal(payloads[0].channels, 2);
		assert.equal(Object.getPrototypeOf(payloads[0].parameters), null);
		assert.equal(payloads[0].parameters.minptime, '10');
		assert.equal(payloads[0].parameters.useinbandfec, '1');
	});
});

describe('src/rtc/records', () => {
	test('round-trips text, datagram, channel data, and encoded frame records', () => {
		const text = records.decodeText(records.encodeText({ a: '1', b: 'hi' }));
		assert.equal(Object.getPrototypeOf(text), null);
		assert.equal(text.a, '1');
		assert.equal(text.b, 'hi');

		const payload = new Uint8Array([1, 2, 3, 4]);
		const dgram = records.decodeTransmit(
			records.encodeDatagram(
				'udp',
				'127.0.0.1:5000',
				'198.51.100.1:6000',
				payload,
			),
		);
		assert.equal(dgram.proto, 'udp');
		assert.equal(dgram.source, '127.0.0.1:5000');
		assert.equal(dgram.destination, '198.51.100.1:6000');
		assert.deepEqual([...dgram.payload], [1, 2, 3, 4]);

		const ch = records.decodeChannelData(
			records.encodeChannelSend(7, true, payload),
		);
		assert.equal(ch.channel, 7);
		assert.equal(ch.binary, true);
		assert.deepEqual([...ch.payload], [1, 2, 3, 4]);

		const frameBytes = records.encodeFrame(
			{
				media: 0,
				pt: 96,
				flags: records.FLAG_KEYFRAME | records.FLAG_DESCRIBED,
				level: records.ABSENT,
				orientation: records.ABSENT,
				colour: 0x01020304,
				time: 90000n,
				rid: 'q',
				payload,
				width: 320,
				height: 240,
				svc: { id: 5, deps: [4], temporal: 0, layers: 2, chain: 1 },
			},
			12,
		);
		assert.ok(frameBytes.length > 20 + payload.length);
		assert.equal(frameBytes[0], 0);
		assert.equal(frameBytes[1], 96);
	});
});
