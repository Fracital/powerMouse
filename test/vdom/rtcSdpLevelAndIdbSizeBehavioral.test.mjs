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

const sdp = await loadModule('src/rtc/sdp.ts');
const level = await loadModule('src/rtc/level.ts');
const idbSize = await loadModule('src/inject/idbSize.ts');

describe('src/rtc/sdp, src/rtc/level, and src/inject/idbSize behavioral', () => {
	test('sdp parses sessions/medias, validates IPv4/addresses, candidates, and strips candidates', () => {
		const raw = [
			'v=0',
			'o=- 123 2 IN IP4 127.0.0.1',
			'a=group:BUNDLE 0',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111',
			'c=IN IP4 0.0.0.0',
			'a=mid:0',
			'a=rtpmap:111 opus/48000/2',
			'a=sendrecv',
			'a=candidate:1 1 udp 2130706431 192.0.2.1 50000 typ host',
			'',
		].join('\r\n');
		const parsed = sdp.parseSdp(raw);
		assert.equal(parsed.origin, '- 123 2 IN IP4 127.0.0.1');
		assert.equal(sdp.first(parsed.session, 'group'), 'BUNDLE 0');
		assert.equal(parsed.medias.length, 1);
		assert.equal(parsed.medias[0].kind, 'audio');
		assert.equal(parsed.medias[0].connection, 'IN IP4 0.0.0.0');
		assert.equal(sdp.first(parsed.medias[0].attributes, 'sendrecv'), null);
		assert.deepEqual(sdp.all(parsed.medias[0].attributes, 'mid'), ['0']);

		assert.equal(sdp.isIPv4('192.0.2.1'), true);
		assert.equal(sdp.isIPv4('256.0.0.1'), false);
		assert.equal(sdp.isIPv4('1.2.3'), false);
		assert.equal(sdp.isAddress('2001:db8::1'), true);
		assert.equal(sdp.isAddress('example.local'), false);

		const fields = sdp.candidateFields(
			'candidate:1 1 udp 2130706431 192.0.2.1 50000 typ host generation 0',
		);
		assert.equal(fields.type, 'host');
		assert.deepEqual(fields.rest, ['generation', '0']);
		assert.equal(
			sdp.candidateLine(fields),
			'candidate:1 1 udp 2130706431 192.0.2.1 50000 typ host generation 0',
		);
		assert.equal(sdp.candidateFields('bad candidate'), null);

		const stripped = sdp.stripCandidates(raw);
		assert.equal(stripped.candidates.length, 1);
		assert.equal(stripped.sdp.includes('a=candidate:'), false);
	});

	test('AudioLevel updates every 11th block and PlayedCount tracks concealment and playout', () => {
		const al = new level.AudioLevel();
		const block = new Float32Array(480).fill(0.5);
		for (let i = 0; i < 10; i++) al.add([block], 480, 48000);
		assert.equal(al.level, 0);
		al.add([block], 480, 48000);
		assert.ok(Math.abs(al.level - 16384 / 32767) < 1e-6);
		assert.ok(al.energy > 0.02);
		assert.ok(Math.abs(al.duration - 0.11) < 1e-9);

		const pc = new level.PlayedCount();
		pc.made(480, true, false, 8000, 0, 20);
		pc.made(480, true, true, 8000, 0, 20);
		pc.made(480, false, false, 8000, 10, 20);
		pc.correct(480, 8000);
		pc.played([block], 480, 8000);
		const st = pc.stats;
		assert.equal(st.concealmentEvents, 1);
		assert.equal(st.concealedSamples, 240);
		assert.equal(st.silentConcealedSamples, 80);
		assert.equal(st.jitterBufferEmittedCount, 80);
		assert.equal(st.totalSamplesReceived, 80);
		assert.equal(st.playout.totalSamplesCount, 480);
	});

	test('snappySize shrinks zeros and skips short inputs; recordSize handles large and cyclic values', () => {
		const empty = new Uint8Array(0);
		assert.equal(idbSize.snappySize({ length: 0, at: () => 0 }), 1);
		const small = new Uint8Array([1, 2, 3, 4, 5]);
		assert.ok(
			idbSize.snappySize({ length: small.length, at: (i) => small[i] }) > 5,
		);
		const zeros = new Uint8Array(128 * 1024);
		const zSize = idbSize.snappySize({
			length: zeros.length,
			at: (i) => zeros[i],
		});
		assert.ok(zSize < zeros.length / 10);

		const tagOf = Object.prototype.toString;
		const big = new Uint8Array(96 * 1024);
		const bigRec = idbSize.recordSize('k', big, tagOf);
		assert.ok(bigRec < big.byteLength / 5);

		const cyc = { a: 1 };
		cyc.self = cyc;
		assert.ok(idbSize.recordSize('cyc', cyc, tagOf) > 0);
		assert.ok(idbSize.recordSize('empty', empty, tagOf) > 0);
	});
});
