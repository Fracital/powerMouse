import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-stack-formats-entry.mjs`;
const bundle = `${outDir}rtc-stack-formats.mjs`;

writeFileSync(
	entry,
	`export { stackFormats, parsePayloads } from ${JSON.stringify(`${root}src/rtc/formats.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { stackFormats, parsePayloads } = await import(
	pathToFileURL(bundle).href
);

test('stackFormats returns null for empty or application-only SDP', () => {
	assert.equal(stackFormats(''), null);
	assert.equal(
		stackFormats(
			[
				'v=0',
				'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
				'a=mid:0',
			].join('\r\n'),
		),
		null,
	);
});

test('stackFormats extracts codecs and extmaps, deduplicates ids, and round-trips through parsePayloads', () => {
	const sdp = [
		'v=0',
		'm=audio 9 UDP/TLS/RTP/SAVPF 111 0 111',
		'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
		'a=extmap:2/sendonly urn:ietf:params:rtp-hdrext:sdes:mid extra-attr',
		'a=extmap:2 urn:duplicate-ignored',
		'a=extmap:bad-no-space',
		'a=rtpmap:111 opus/48000/2',
		'a=fmtp:111 minptime=10;useinbandfec=1',
		'a=rtpmap:0 PCMU/8000',
		'm=video 9 UDP/TLS/RTP/SAVPF 96',
		'a=rtpmap:96 VP8/90000',
	].join('\r\n');

	const formats = stackFormats(sdp);
	assert.ok(formats);
	assert.equal(
		formats.codecs,
		'111,opus,48000,2,minptime=10;useinbandfec=1|0,PCMU,8000,,|96,VP8,90000,,',
	);
	assert.equal(
		formats.exts,
		'1:urn:ietf:params:rtp-hdrext:ssrc-audio-level|2:urn:ietf:params:rtp-hdrext:sdes:mid',
	);

	const payloads = parsePayloads(formats.codecs);
	assert.equal(payloads.length, 3);
	assert.equal(payloads[0].pt, 111);
	assert.equal(payloads[0].name, 'opus');
	assert.equal(payloads[0].clock, 48000);
	assert.equal(payloads[0].channels, 2);
	assert.equal(payloads[0].parameters.useinbandfec, '1');
	assert.equal(payloads[1].pt, 0);
	assert.equal(payloads[1].channels, 1);
	assert.equal(payloads[2].pt, 96);
	assert.equal(payloads[2].clock, 90000);
});
