import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSdp() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { parseSdp } from './src/rtc/sdp.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('parseSdp scanner handles CRLF, LF, trailing whitespace, NBSP, valueless attributes, and colon boundaries', async () => {
	const { parseSdp } = await loadSdp();
	const sdp = [
		'v=0',
		'o=- 123 2 IN IP4 127.0.0.1  ',
		's=-',
		'a=group:BUNDLE 0 1\t',
		'a=extmap-allow-mixed\u00a0',
		'm=audio 9 UDP/TLS/RTP/SAVPF 111 0',
		'c=IN IP4 0.0.0.0',
		'a=mid:0',
		'a=sendrecv',
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'a=mid:1',
		'a=sctp-port:5000',
		'badline',
		'',
	].join('\r\n');

	const parsed = parseSdp(sdp);
	assert.equal(parsed.origin, '- 123 2 IN IP4 127.0.0.1');
	assert.deepEqual(parsed.session, [
		['group', 'BUNDLE 0 1'],
		['extmap-allow-mixed', null],
	]);
	assert.equal(parsed.medias.length, 2);
	assert.equal(parsed.medias[0].kind, 'audio');
	assert.equal(parsed.medias[0].port, '9');
	assert.equal(parsed.medias[0].protocol, 'UDP/TLS/RTP/SAVPF');
	assert.deepEqual(parsed.medias[0].formats, ['111', '0']);
	assert.equal(parsed.medias[0].connection, 'IN IP4 0.0.0.0');
	assert.deepEqual(parsed.medias[0].attributes, [
		['mid', '0'],
		['sendrecv', null],
	]);
	assert.equal(parsed.medias[1].kind, 'application');
	assert.deepEqual(parsed.medias[1].attributes, [
		['mid', '1'],
		['sctp-port', '5000'],
	]);

	// Colon on a subsequent line must not leak into an attribute without a colon.
	const colonLeak = parseSdp('a=sendonly\na=mid:0\n');
	assert.deepEqual(colonLeak.session, [
		['sendonly', null],
		['mid', '0'],
	]);
});
