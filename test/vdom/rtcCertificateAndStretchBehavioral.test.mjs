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

const { generateCertificate, hex } = await loadModule('src/rtc/certificate.ts');
const { STRETCH_INPUT, expandLagOf, stretch } =
	await loadModule('src/rtc/stretch.ts');

describe('src/rtc/certificate', () => {
	test('generates a valid self-signed X.509 ECDSA P-256 certificate with matching SHA-256 fingerprint', async () => {
		const cert = await generateCertificate();
		assert.ok(cert.certificate instanceof Uint8Array);
		assert.ok(cert.privateKey instanceof Uint8Array);
		assert.ok(cert.certificate.length > 100);
		assert.ok(cert.privateKey.length > 50);
		assert.ok(cert.expires > Date.now());

		const digest = createHash('sha256').update(cert.certificate).digest();
		const expectedFp = `sha-256 ${Array.from(digest)
			.map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
			.join(':')}`;
		assert.equal(cert.fingerprint, expectedFp);
		assert.equal(hex(new Uint8Array([0x00, 0xab, 0xff])), '00abff');

		const x509 = new X509Certificate(Buffer.from(cert.certificate));
		assert.equal(x509.subject, 'CN=WebRTC');
		assert.equal(x509.issuer, 'CN=WebRTC');
		assert.equal(x509.verify(x509.publicKey), true);
	});
});

describe('src/rtc/stretch', () => {
	test('accelerates and preemptively expands periodic speech and rejects short buffers', () => {
		const period = 240; // 200 Hz at 48 kHz
		const plane = new Float32Array(STRETCH_INPUT);
		for (let i = 0; i < plane.length; i++) {
			plane[i] = 0.5 * Math.sin((2 * Math.PI * i) / period);
		}

		assert.equal(stretch([plane], 1000, 'accelerate', 0, 0), null);
		assert.equal(
			stretch([plane], STRETCH_INPUT, 'preemptive', STRETCH_INPUT - 10, 20),
			null,
		);

		const accel = stretch([plane], STRETCH_INPUT, 'accelerate', 0, 0);
		assert.ok(accel !== null);
		assert.ok(accel.change < 0);
		assert.equal(accel.length, STRETCH_INPUT + accel.change);
		assert.equal(accel.planes[0].length, accel.length);

		const expand = stretch([plane], STRETCH_INPUT, 'preemptive', 0, 0);
		assert.ok(expand !== null);
		assert.ok(expand.change > 0);
		assert.equal(expand.length, STRETCH_INPUT + expand.change);
		assert.equal(expand.planes[0].length, expand.length);

		const history = new Float32Array(1500);
		for (let i = 0; i < history.length; i++) {
			history[i] = 0.5 * Math.sin((2 * Math.PI * i) / period);
		}
		const lagInfo = expandLagOf(history);
		assert.equal(lagInfo.lags.length, 3);
		assert.ok(lagInfo.alike > 0.9);
		assert.ok(Math.abs(lagInfo.longest - period) <= 12);
	});
});
