import assert from 'node:assert/strict';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tmpDir;
let certMod;
let g722Mod;

before(async () => {
	tmpDir = mkdtempSync(join(tmpdir(), 'stomp-cert-g722-'));
	const certOut = join(tmpDir, 'certificate.mjs');
	const g722Out = join(tmpDir, 'g722.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/rtc/certificate.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: certOut,
		}),
		esbuild.build({
			entryPoints: ['src/rtc/g722.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node20',
			outfile: g722Out,
		}),
	]);
	certMod = await import(pathToFileURL(certOut).href);
	g722Mod = await import(pathToFileURL(g722Out).href);
});

after(() => {
	if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

it('generateCertificate emits valid self-signed ECDSA P-256 X.509 DER with matching fingerprint', async () => {
	const cert = await certMod.generateCertificate();
	assert.ok(cert.certificate instanceof Uint8Array);
	assert.ok(cert.privateKey instanceof Uint8Array);
	assert.ok(cert.expires > Date.now());

	const x509 = new X509Certificate(Buffer.from(cert.certificate));
	assert.equal(x509.subject, 'CN=WebRTC');
	assert.equal(x509.issuer, 'CN=WebRTC');
	assert.equal(x509.verify(x509.publicKey), true);

	const priv = createPrivateKey({
		key: Buffer.from(cert.privateKey),
		format: 'der',
		type: 'pkcs8',
	});
	assert.equal(x509.checkPrivateKey(priv), true);

	const expectedDigest = createHash('sha256')
		.update(cert.certificate)
		.digest()
		.toString('hex')
		.toUpperCase()
		.match(/.{2}/g)
		.join(':');
	assert.equal(cert.fingerprint, `sha-256 ${expectedDigest}`);
});

it('G722Encoder/G722Decoder handle odd-length streaming, empty calls, and 400Hz round-trip', () => {
	const enc = new g722Mod.G722Encoder();
	const dec = new g722Mod.G722Decoder();

	// Empty input produces empty output without corrupting state.
	assert.equal(enc.encode(new Int16Array(0)).length, 0);
	assert.equal(dec.decode(new Uint8Array(0)).length, 0);

	// Odd-length chunk holds the trailing sample until the next call.
	const odd1 = new Int16Array([100, 200, 300]);
	const b1 = enc.encode(odd1);
	assert.equal(b1.length, 1);
	const odd2 = new Int16Array([400]);
	const b2 = enc.encode(odd2);
	assert.equal(b2.length, 1);

	const combined = new Uint8Array(b1.length + b2.length);
	combined.set(b1, 0);
	combined.set(b2, b1.length);
	const encFresh = new g722Mod.G722Encoder();
	assert.deepEqual(
		combined,
		encFresh.encode(new Int16Array([100, 200, 300, 400])),
	);

	// 400Hz sine round-trip preserves signal energy.
	const samples = new Float32Array(320);
	for (let i = 0; i < samples.length; i++) {
		samples[i] = Math.sin((2 * Math.PI * 400 * i) / 16000) * 0.5;
	}
	const encFloat = new g722Mod.G722Encoder();
	const decFloat = new g722Mod.G722Decoder();
	const encoded = g722Mod.g722Encode(encFloat, samples);
	assert.equal(encoded.length, 160);
	const decoded = g722Mod.g722Decode(decFloat, encoded);
	assert.equal(decoded.length, 320);
	let maxAbs = 0;
	for (let i = 0; i < decoded.length; i++) {
		const a = Math.abs(decoded[i]);
		if (a > maxAbs) maxAbs = a;
	}
	assert.ok(maxAbs > 0.3 && maxAbs < 0.8, `unexpected peak ${maxAbs}`);
});
