import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { packExtension, writeZip } from './src/extensions/pack.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
const enc = new TextEncoder();

test('writeZip is deterministic across key order and stores tiny files while deflating repetitive data', async () => {
	const tiny = enc.encode('hi');
	const big = enc.encode('A'.repeat(2048));
	const z1 = await mod.writeZip({ 'b.txt': big, 'a.txt': tiny });
	const z2 = await mod.writeZip({ 'a.txt': tiny, 'b.txt': big });
	assert.deepEqual(z1, z2);

	const dv = new DataView(z1.buffer, z1.byteOffset, z1.byteLength);
	// First local header (a.txt, stored method 0).
	assert.equal(dv.getUint32(0, true), 0x04034b50);
	assert.equal(dv.getUint16(8, true), 0);
	// Second local header follows 30 + len('a.txt') + len('hi').
	const second = 30 + 5 + 2;
	assert.equal(dv.getUint32(second, true), 0x04034b50);
	assert.equal(dv.getUint16(second + 8, true), 8);
});

test('packExtension validates manifest presence, PEM header, and RSA key data', async () => {
	await assert.rejects(() => mod.packExtension({}), /manifest\.json/);

	const files = { 'manifest.json': enc.encode('{"name":"x"}') };
	await assert.rejects(
		() => mod.packExtension(files, 'not a pem'),
		/PKCS#8 PEM/,
	);
	await assert.rejects(
		() =>
			mod.packExtension(
				files,
				'-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----',
			),
		/not an RSA key/,
	);
});
