import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRtcValidation() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				Refusal,
				candidateLine,
				channelChecked,
				channelInit,
				serversRefusal,
				utf8Length,
			} from './src/inject/rtcValidation.ts';`,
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

test('utf8Length counts ASCII, 2-byte, 3-byte, and surrogate-pair emoji accurately', async () => {
	const { utf8Length } = await loadRtcValidation();
	assert.equal(utf8Length(''), 0);
	assert.equal(utf8Length('abc'), 3);
	assert.equal(utf8Length('\u00e9'), 2);
	assert.equal(utf8Length('\u4e2d'), 3);
	assert.equal(utf8Length('\u{1f600}'), 4);
	assert.equal(utf8Length('a\u00e9\u4e2d\u{1f600}'), 10);
});

test('channelInit and channelChecked enforce WebIDL and negotiated constraints', async () => {
	const { Refusal, channelChecked, channelInit } = await loadRtcValidation();

	const valid = channelInit('chat', { id: 7, negotiated: true }, true);
	assert.deepEqual(channelChecked(valid), valid);

	// Non-negotiated channel clears explicit id in channelChecked.
	const nonNeg = channelInit('chat', { id: 5, negotiated: false }, true);
	assert.equal(channelChecked(nonNeg).id, null);

	// Both maxPacketLifeTime and maxRetransmits rejected.
	const both = channelInit(
		'chat',
		{ maxPacketLifeTime: 100, maxRetransmits: 2 },
		true,
	);
	assert.throws(() => channelChecked(both), Refusal);

	// id === -1 fails enforced unsigned short range.
	assert.throws(() => channelInit('chat', { id: -1 }, true), Refusal);

	// id > 65534 rejected by channelChecked.
	const tooHigh = channelInit('chat', { id: 65535, negotiated: true }, true);
	assert.throws(() => channelChecked(tooHigh), Refusal);

	// negotiated without id rejected.
	const missingId = channelInit('chat', { negotiated: true }, true);
	assert.throws(() => channelChecked(missingId), Refusal);
});

test('serversRefusal and candidateLine validate ICE URIs and candidate syntax', async () => {
	const { candidateLine, serversRefusal } = await loadRtcValidation();

	assert.equal(
		serversRefusal([
			{ urls: ['stun:stun.example.test:3478'], username: '', credential: '' },
		]),
		null,
	);

	const emptyUri = serversRefusal([{ urls: [], username: '', credential: '' }]);
	assert.equal(emptyUri?.name, 'SyntaxError');
	assert.match(emptyUri?.message ?? '', /Empty uri/);

	const badTransport = serversRefusal([
		{
			urls: ['turn:turn.example.test:3478?transport=sctp'],
			username: 'u',
			credential: 'p',
		},
	]);
	assert.equal(badTransport?.name, 'SyntaxError');
	assert.match(badTransport?.message ?? '', /udp or tcp/i);

	const okLine = candidateLine(
		'candidate:1 1 udp 2122260223 192.0.2.1 54400 typ host',
	);
	assert.equal(typeof okLine, 'string');
	assert.equal(
		okLine,
		'candidate:1 1 udp 2122260223 192.0.2.1 54400 typ host generation 0',
	);

	const badEmpty = candidateLine('');
	assert.equal(typeof badEmpty, 'object');
	assert.match(badEmpty.description, /Expect line: candidate:/);

	const badPort = candidateLine(
		'candidate:1 1 udp 2122260223 192.0.2.1 70000 typ host',
	);
	assert.equal(typeof badPort, 'object');
	assert.equal(badPort.description, 'Invalid port');
});
