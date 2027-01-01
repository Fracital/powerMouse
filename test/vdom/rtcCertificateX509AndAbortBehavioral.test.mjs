import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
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

const { generateCertificate } = await loadModule('src/rtc/certificate.ts');
const { peerAbort } = await loadModule('src/rtc/abort.ts');

describe('src/rtc/certificate generateCertificate X.509 DER', () => {
	test('generates a self-signed ECDSA P-256 certificate matching SHA-256 fingerprint', async () => {
		const cert = await generateCertificate();
		const x509 = new X509Certificate(Buffer.from(cert.certificate));
		assert.equal(x509.subject, 'CN=WebRTC');
		assert.equal(x509.issuer, 'CN=WebRTC');
		assert.equal(x509.verify(x509.publicKey), true);

		const digest = createHash('sha256')
			.update(cert.certificate)
			.digest('hex')
			.toUpperCase()
			.match(/.{2}/g)
			.join(':');
		assert.equal(cert.fingerprint, `sha-256 ${digest}`);
		assert.ok(cert.privateKey.length > 0);
		assert.ok(cert.expires > Date.now());
	});
});

describe('src/rtc/abort peerAbort', () => {
	test('formats cause 12, cause 13, and unknown causes with sctpCauseCode 12', () => {
		const hexClose = Buffer.from('Close called').toString('hex');
		assert.deepEqual(peerAbort(12, hexClose), {
			cause: 12,
			message: 'User-Initiated Abort, reason=Close called',
		});

		const hexInfo = Buffer.from('bad chunk').toString('hex');
		assert.deepEqual(peerAbort(13, hexInfo), {
			cause: 12,
			message: 'Protocol Violation, additional_information=bad chunk',
		});

		assert.deepEqual(peerAbort(99, hexInfo), {
			cause: 12,
			message: '',
		});
	});
});
