import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-cert-g722-entry.mjs`;
const bundle = `${outDir}rtc-cert-g722.mjs`;

writeFileSync(
	entry,
	`export { generateCertificate, hex } from ${JSON.stringify(`${root}src/rtc/certificate.ts`)};
export { G722Encoder, G722Decoder, g722Encode, g722Decode } from ${JSON.stringify(`${root}src/rtc/g722.ts`)};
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
	generateCertificate,
	hex,
	G722Encoder,
	G722Decoder,
	g722Encode,
	g722Decode,
} = await import(pathToFileURL(bundle).href);

test('generateCertificate creates a valid ECDSA P-256 self-signed cert and SHA-256 fingerprint', async () => {
	assert.equal(hex(new Uint8Array([0x00, 0x0f, 0xa0, 0xff])), '000fa0ff');

	const cert = await generateCertificate();
	assert.ok(cert.certificate instanceof Uint8Array);
	assert.ok(cert.certificate.byteLength > 100);
	assert.equal(cert.certificate[0], 0x30); // ASN.1 SEQUENCE
	assert.ok(cert.privateKey instanceof Uint8Array);
	assert.ok(cert.privateKey.byteLength > 32);
	assert.match(cert.fingerprint, /^sha-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
});

test('G722 encoder and decoder handle empty arrays and round-trip finite samples', () => {
	const enc = new G722Encoder();
	const dec = new G722Decoder();

	assert.equal(g722Encode(enc, new Float32Array(0)).length, 0);
	assert.equal(g722Decode(dec, new Uint8Array(0)).length, 0);

	// 20 ms at 16 kHz = 320 samples -> 160 G.722 bytes -> 320 decoded samples.
	const input = new Float32Array(320);
	for (let i = 0; i < input.length; i++) {
		input[i] = 0.4 * Math.sin((2 * Math.PI * 500 * i) / 16000);
	}
	const encoded = g722Encode(enc, input);
	assert.equal(encoded.length, 160);

	const decoded = g722Decode(dec, encoded);
	assert.equal(decoded.length, 320);
	for (let i = 0; i < decoded.length; i++) {
		assert.equal(Number.isFinite(decoded[i]), true);
		assert.ok(decoded[i] >= -1.05 && decoded[i] <= 1.05);
	}
});
