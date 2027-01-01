import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRtcValidation() {
	globalThis.__stompRtcSnap = {
		Reflect,
		Function,
		URL,
		isArray: Array.isArray,
		ownIterable: (arr) => arr[Symbol.iterator](),
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/rtcValidation.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('serversRefusal validates ICE server URLs and TURN credentials', async () => {
	const { serversRefusal } = await loadRtcValidation();

	assert.equal(serversRefusal([]), null);
	assert.equal(
		serversRefusal([{ urls: ['stun:stun.example.com:3478'] }]),
		null,
	);
	assert.equal(
		serversRefusal([{ urls: ['stuns:stun.example.com:5349'] }]),
		null,
	);
	assert.equal(
		serversRefusal([
			{
				urls: ['turn:turn.example.com:3478?transport=udp'],
				username: 'u',
				credential: 'p',
			},
		]),
		null,
	);
	assert.ok(serversRefusal([{ urls: [] }]));
	assert.ok(
		serversRefusal([{ urls: ['turn:turn.example.com:3478'], username: 'u' }]),
	);
	assert.ok(
		serversRefusal([
			{
				urls: ['turn:turn.example.com:3478?transport=sctp'],
				username: 'u',
				credential: 'p',
			},
		]),
	);
});

test('candidateLine and channelChecked normalize valid entries and reject invalid ones', async () => {
	const { candidateLine, channelInit, channelChecked } =
		await loadRtcValidation();

	const host = candidateLine(
		'a=candidate:1 1 UDP 2122252543 192.0.2.1 54321 typ host',
	);
	assert.equal(typeof host, 'string');
	assert.match(host, /^candidate:/);
	assert.ok(candidateLine('')?.description);
	assert.ok(candidateLine('not a candidate')?.description);
	assert.ok(
		candidateLine('candidate:1 1 UDP 2122252543 192.0.2.1 99999 typ host')
			?.description,
	);

	const ok = channelChecked(
		channelInit('ch', { negotiated: true, id: 7, ordered: true }),
	);
	assert.equal(ok.label, 'ch');
	assert.equal(ok.negotiated, true);
	assert.equal(ok.id, 7);
	assert.throws(() =>
		channelChecked(
			channelInit('ch', { maxPacketLifeTime: 100, maxRetransmits: 2 }),
		),
	);
	assert.throws(() =>
		channelChecked(channelInit('ch', { negotiated: true, id: -1 })),
	);
	assert.throws(() =>
		channelChecked(channelInit('ch', { negotiated: true, id: 65535 })),
	);
});
