import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-sdp-entry.mjs`;
const bundle = `${outDir}rtc-sdp.mjs`;

writeFileSync(
	entry,
	`export {
	parseSdp,
	first,
	all,
	candidateFields,
	candidateLine,
	isIPv4,
	isAddress,
	stripCandidates,
	midIndex,
} from ${JSON.stringify(`${root}src/rtc/sdp.ts`)};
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

const {
	parseSdp,
	first,
	all,
	candidateFields,
	candidateLine,
	isIPv4,
	isAddress,
	stripCandidates,
	midIndex,
} = await import(pathToFileURL(bundle).href);

test('parseSdp, first, all, and midIndex handle empty and multi-section SDP', () => {
	const empty = parseSdp('');
	assert.deepEqual(empty.session, []);
	assert.deepEqual(empty.medias, []);

	const sdp = [
		'v=0',
		'o=- 1 2 IN IP4 127.0.0.1',
		's=-',
		'm=audio 9 UDP/TLS/RTP/SAVPF 111',
		'a=mid:0',
		'a=rtpmap:111 opus/48000/2',
		'a=candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host',
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'a=mid:data',
	].join('\r\n');

	const parsed = parseSdp(sdp);
	assert.equal(parsed.medias.length, 2);
	assert.equal(parsed.medias[0].kind, 'audio');
	assert.equal(first(parsed.medias[0].attributes, 'mid'), '0');
	assert.equal(all(parsed.medias[0].attributes, 'rtpmap').length, 1);
	assert.equal(first(parsed.medias[0].attributes, 'missing'), null);
	assert.equal(midIndex(sdp, '0'), 0);
	assert.equal(midIndex(sdp, 'data'), 1);
	assert.equal(midIndex(sdp, 'nope'), -1);

	const stripped = stripCandidates(sdp);
	assert.equal(stripped.candidates.length, 1);
	assert.equal(stripped.sdp.includes('a=candidate:'), false);
});

test('candidateFields, candidateLine, isIPv4, and isAddress validate inputs cleanly', () => {
	assert.equal(isIPv4('192.0.2.1'), true);
	assert.equal(isIPv4('256.0.0.1'), false);
	assert.equal(isIPv4('example.test'), false);
	assert.equal(isIPv4(''), false);

	assert.equal(isAddress('192.0.2.1'), true);
	assert.equal(isAddress('2001:db8::1'), true);
	assert.equal(isAddress('host.local'), false);

	assert.equal(candidateFields(''), null);
	assert.equal(candidateFields('bad candidate'), null);

	const parsed = candidateFields(
		'1 1 udp 2122260223 192.0.2.1 5000 typ host generation 0',
	);
	assert.ok(parsed);
	assert.equal(parsed.foundation, '1');
	assert.equal(parsed.protocol, 'udp');
	assert.equal(parsed.address, '192.0.2.1');
	assert.equal(parsed.port, '5000');
	assert.equal(parsed.type, 'host');
	const rendered = candidateLine(parsed);
	assert.match(
		rendered,
		/^candidate:1 1 udp 2122260223 192\.0\.2\.1 5000 typ host/,
	);
});
