import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

const { md5 } = await loadModule('src/rtc/md5.ts');
const { stripCandidates, parseSdp, first, isIPv4 } =
	await loadModule('src/rtc/sdp.ts');

describe('src/rtc/md5', () => {
	test('matches Node crypto MD5 across block boundaries and TURN key format', () => {
		for (const len of [0, 1, 3, 14, 55, 56, 64, 200]) {
			const input = Uint8Array.from({ length: len }, (_, i) => (i * 37) & 0xff);
			const got = Buffer.from(md5(input)).toString('hex');
			const want = createHash('md5').update(input).digest('hex');
			assert.equal(got, want, `mismatch at length ${len}`);
		}
		const turnInput = new TextEncoder().encode('user:realm:secret');
		assert.equal(
			Buffer.from(md5(turnInput)).toString('hex'),
			createHash('md5').update(turnInput).digest('hex'),
		);
	});
});

describe('src/rtc/sdp', () => {
	test('stripCandidates, parseSdp, first, and isIPv4 parse SDP lines and addresses', () => {
		const raw = [
			'v=0',
			'o=- 123 2 IN IP4 127.0.0.1',
			'a=group:BUNDLE 0',
			'm=audio 9 UDP/TLS/RTP/SAVPF 111',
			'c=IN IP4 0.0.0.0',
			'a=mid:0',
			'a=candidate:1 1 udp 100 198.51.100.1 5000 typ host',
			'a=sendrecv',
		].join('\r\n');

		const stripped = stripCandidates(raw);
		assert.deepEqual(stripped.candidates, [
			'candidate:1 1 udp 100 198.51.100.1 5000 typ host',
		]);
		assert.equal(stripped.sdp.includes('a=candidate:'), false);

		const parsed = parseSdp(stripped.sdp);
		assert.equal(parsed.origin, '- 123 2 IN IP4 127.0.0.1');
		assert.equal(first(parsed.session, 'group'), 'BUNDLE 0');
		assert.equal(parsed.medias.length, 1);
		assert.equal(parsed.medias[0].kind, 'audio');
		assert.equal(parsed.medias[0].connection, 'IN IP4 0.0.0.0');
		assert.equal(first(parsed.medias[0].attributes, 'mid'), '0');

		assert.equal(isIPv4('127.0.0.1'), true);
		assert.equal(isIPv4('255.255.255.255'), true);
		assert.equal(isIPv4('256.0.0.1'), false);
		assert.equal(isIPv4('127.0.0'), false);
		assert.equal(isIPv4('example.com'), false);
	});
});
