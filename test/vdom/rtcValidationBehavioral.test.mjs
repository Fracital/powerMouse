import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRtcValidation() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/rtcValidation.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		banner: {
			js: 'const ownIterable = (x) => x[Symbol.iterator]();',
		},
		plugins: [
			{
				name: 'stub-rtc-globals',
				setup(build) {
					build.onResolve({ filter: /^\.\/dom\/rtcStackGlobals$/ }, () => ({
						path: 'stub:rtcGlobals',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export const isArray = Array.isArray;',
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('rtcValidation utf8Length, configuration, and serversRefusal enforce WebRTC rules', async () => {
	const { Refusal, utf8Length, configuration, serversRefusal } =
		await loadRtcValidation();

	assert.equal(utf8Length('abc'), 3);
	assert.equal(utf8Length('e\u0301'), 3);
	assert.equal(utf8Length('\u00e9'), 2);
	assert.equal(utf8Length('\u{1F600}'), 4);

	const noCert = () => {
		throw new Error('bad cert');
	};
	const defaults = configuration(null, false, noCert);
	assert.equal(defaults.bundlePolicy, 'balanced');
	assert.equal(defaults.iceTransportPolicy, 'all');
	assert.equal(defaults.rtcpMuxPolicy, 'require');
	assert.deepEqual(defaults.iceServers, []);

	assert.throws(
		() => configuration('bad', false, noCert),
		(e) => e instanceof Refusal && e.name === 'TypeError',
	);
	assert.throws(
		() =>
			configuration(
				{ iceServers: [{ urls: 'turn:relay.example:3478' }] },
				false,
				noCert,
			),
		(e) => e instanceof Refusal && e.name === 'InvalidAccessError',
	);

	const valid = configuration(
		{
			bundlePolicy: 'max-bundle',
			iceServers: [
				{
					urls: [
						'stun:stun.example:3478',
						'turn:turn.example:3478?transport=udp',
					],
					username: 'u',
					credential: 'p',
				},
			],
		},
		false,
		noCert,
	);
	assert.equal(valid.bundlePolicy, 'max-bundle');
	assert.equal(serversRefusal(valid.iceServers), null);

	assert.equal(
		serversRefusal([{ urls: [], username: '', credential: '' }])?.name,
		'SyntaxError',
	);
	assert.equal(
		serversRefusal([
			{
				urls: ['stun:user@stun.example:3478'],
				username: '',
				credential: '',
			},
		])?.name,
		'SyntaxError',
	);
	assert.equal(
		serversRefusal([
			{
				urls: ['turn:turn.example:3478'],
				username: 'a'.repeat(510),
				credential: 'p',
			},
		])?.name,
		'InvalidAccessError',
	);
});

test('rtcValidation channelInit, channelChecked, and candidateLine match Chrome checks', async () => {
	const { Refusal, channelInit, channelChecked, candidateLine } =
		await loadRtcValidation();

	const init = channelInit(
		'chat',
		{ ordered: false, id: 7, negotiated: true },
		true,
	);
	assert.equal(init.label, 'chat');
	assert.equal(init.ordered, false);
	assert.equal(channelChecked(init).id, 7);

	const nonNeg = channelInit('dc', { id: 5, negotiated: false }, true);
	assert.equal(channelChecked(nonNeg).id, null);

	assert.throws(
		() => channelChecked(channelInit('dc', { negotiated: true }, true)),
		(e) => e instanceof Refusal && /id set/.test(e.message),
	);
	assert.throws(
		() =>
			channelChecked(
				channelInit('dc', { maxRetransmits: 1, maxPacketLifeTime: 10 }, true),
			),
		(e) => e instanceof Refusal && /both max retransmits/.test(e.message),
	);
	assert.throws(
		() => channelChecked(channelInit('dc', { id: 65535 }, true)),
		(e) => e instanceof Refusal && /id > 65534/.test(e.message),
	);

	// Unenforced short wraps modulo 65536.
	assert.equal(
		channelInit('dc', { maxRetransmits: 65537 }, false).maxRetransmits,
		1,
	);

	const udp = candidateLine(
		'a=candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host generation 0 network-cost 1500',
	);
	assert.equal(
		udp,
		'candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host generation 0 network-cost 999',
	);

	const tcpActive = candidateLine(
		'candidate:2 1 TCP 1518280447 192.0.2.2 12345 typ host tcptype active',
	);
	assert.equal(
		tcpActive,
		'candidate:2 1 tcp 1518280447 192.0.2.2 9 typ host tcptype active generation 0',
	);

	const bad = candidateLine('candidate:1 1 SCTP 100 192.0.2.1 5000 typ host');
	assert.equal(bad.description, 'Unsupported transport type');
});
