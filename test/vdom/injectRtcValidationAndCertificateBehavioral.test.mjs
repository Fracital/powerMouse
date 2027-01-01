import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint, plugins = []) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const rtcGlobalsStub = {
	name: 'rtc-globals-stub',
	setup(build) {
		build.onResolve({ filter: /^\.\/dom\/rtcStackGlobals$/ }, () => ({
			path: 'stub:rtcStackGlobals',
			namespace: 'stub',
		}));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
			contents:
				'export const isArray = Array.isArray; globalThis.ownIterable = (a) => a[Symbol.iterator]();',
			loader: 'js',
		}));
	},
};

const rtcVal = await loadModule('src/inject/rtcValidation.ts', [
	rtcGlobalsStub,
]);
const certMod = await loadModule('src/rtc/certificate.ts');

describe('src/inject/rtcValidation and src/rtc/certificate behavioral', () => {
	test('utf8Length, configuration, serversRefusal, channelInit, and candidateLine match Chrome rules', () => {
		for (const sample of ['', 'ascii', 'caf\u00e9', '\u{1f600}', '\ud800']) {
			assert.equal(
				rtcVal.utf8Length(sample),
				Buffer.byteLength(sample, 'utf8'),
			);
		}

		const ok = rtcVal.configuration(
			{
				iceCandidatePoolSize: 4,
				iceServers: [
					{ urls: 'stun:stun.example:3478' },
					{
						urls: ['turn:turn.example:3478?transport=udp'],
						username: 'u',
						credential: 'p',
					},
				],
			},
			false,
			() => Date.now() + 10000,
		);
		assert.equal(ok.iceCandidatePoolSize, 4);
		assert.equal(rtcVal.serversRefusal(ok.iceServers), null);
		assert.equal(
			rtcVal.configuration(null, false, () => 0).bundlePolicy,
			'balanced',
		);

		assert.throws(
			() => rtcVal.configuration('bad', false, () => 0),
			(err) => err.name === 'TypeError',
		);
		assert.throws(
			() => rtcVal.configuration({ iceCandidatePoolSize: 256 }, false, () => 0),
			(err) => err.name === 'TypeError',
		);
		assert.throws(
			() =>
				rtcVal.configuration(
					{ iceServers: [{ urls: 'stun:stun.example:3478?transport=udp' }] },
					false,
					() => 0,
				),
			(err) => err.name === 'SyntaxError',
		);

		const ch = rtcVal.channelInit('chat', { maxRetransmits: 2 }, true);
		assert.equal(rtcVal.channelChecked(ch).maxRetransmits, 2);
		assert.throws(
			() =>
				rtcVal.channelChecked(
					rtcVal.channelInit(
						'chat',
						{ maxPacketLifeTime: 100, maxRetransmits: 1 },
						true,
					),
				),
			(err) => err.name === 'TypeError',
		);

		assert.equal(
			rtcVal.candidateLine('a=candidate:1 1 UDP 100 192.0.2.1 50000 typ host'),
			'candidate:1 1 udp 100 192.0.2.1 50000 typ host generation 0',
		);
		assert.equal(
			typeof rtcVal.candidateLine('not a candidate').description,
			'string',
		);
	});

	test('generateCertificate produces a valid self-signed ECDSA P-256 X.509 certificate', async () => {
		const made = await certMod.generateCertificate();
		const x509 = new crypto.X509Certificate(made.certificate);
		assert.equal(x509.subject, 'CN=WebRTC');
		assert.equal(x509.issuer, 'CN=WebRTC');
		assert.equal(made.fingerprint, `sha-256 ${x509.fingerprint256}`);
		assert.equal(x509.verify(x509.publicKey), true);
		const priv = crypto.createPrivateKey({
			key: Buffer.from(made.privateKey),
			format: 'der',
			type: 'pkcs8',
		});
		assert.equal(x509.checkPrivateKey(priv), true);
		assert.equal(certMod.hex(new Uint8Array([0x0a, 0xff])), '0aff');
	});
});
