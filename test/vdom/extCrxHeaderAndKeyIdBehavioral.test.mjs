import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCrx() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					EXTENSION_ID,
					idFromBytes,
					idFromKey,
					idFromText,
					isCrx,
					parseCrx,
				} from './src/extensions/crx.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

const enc = new TextEncoder();

function varint(n) {
	const out = [];
	while (n > 0x7f) {
		out.push((n & 0x7f) | 0x80);
		n = Math.floor(n / 128);
	}
	out.push(n);
	return new Uint8Array(out);
}

function concat(parts) {
	const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

function u32(v) {
	const b = new Uint8Array(4);
	new DataView(b.buffer).setUint32(0, v, true);
	return b;
}

function ldField(num, bytes) {
	return concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
}

test('idFromBytes, idFromKey, idFromText, and EXTENSION_ID match Chrome alphabet', async () => {
	const { EXTENSION_ID, idFromBytes, idFromKey, idFromText } = await loadCrx();
	const bytes = new Uint8Array(20);
	for (let i = 0; i < 20; i++) bytes[i] = i;
	const id = idFromBytes(bytes);
	assert.equal(id.length, 32);
	assert.equal(EXTENSION_ID.test(id), true);
	assert.equal(id.slice(0, 4), 'aaab');

	const k1 = await idFromKey(enc.encode('pub-key'));
	const k2 = await idFromText('pub-key');
	assert.equal(k1, k2);
	assert.equal(EXTENSION_ID.test(k1), true);
});

test('isCrx and parseCrx handle plain zip, CRX2, CRX3 wire types, truncation, and unsupported versions', async () => {
	const { idFromBytes, isCrx, parseCrx } = await loadCrx();

	const plain = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
	assert.equal(isCrx(plain), false);
	assert.deepEqual(parseCrx(plain), {
		zip: plain,
		crxId: null,
		publicKey: null,
	});

	// Short buffer starting with Cr24 is not treated as CRX.
	assert.equal(isCrx(enc.encode('Cr24')), false);

	// Valid CRX2 extracts publicKey and zip tail.
	const key = new Uint8Array([1, 2, 3, 4]);
	const sig = new Uint8Array([5, 6]);
	const zipBody = new Uint8Array([9, 8, 7]);
	const crx2 = concat([
		enc.encode('Cr24'),
		u32(2),
		u32(key.length),
		u32(sig.length),
		key,
		sig,
		zipBody,
	]);
	assert.equal(isCrx(crx2), true);
	const p2 = parseCrx(crx2);
	assert.deepEqual(p2.publicKey, key);
	assert.deepEqual(p2.zip, zipBody);
	assert.equal(p2.crxId, null);

	// Truncated CRX2 throws.
	const badCrx2 = concat([
		enc.encode('Cr24'),
		u32(2),
		u32(10),
		u32(10),
		new Uint8Array(4),
	]);
	assert.throws(() => parseCrx(badCrx2), /truncated crx2 header/);

	// CRX3 with skipped wire types 0 (varint), 1 (64-bit), 5 (32-bit) before field 10000.
	const rawId = new Uint8Array(16).fill(0xab);
	const signedData = ldField(1, rawId);
	const header = concat([
		varint(3 * 8 + 0),
		varint(42),
		varint(4 * 8 + 5),
		u32(0x11223344),
		varint(5 * 8 + 1),
		new Uint8Array(8),
		ldField(10000, signedData),
	]);
	const crx3 = concat([
		enc.encode('Cr24'),
		u32(3),
		u32(header.length),
		header,
		zipBody,
	]);
	const p3 = parseCrx(crx3);
	assert.equal(p3.crxId, idFromBytes(rawId));
	assert.deepEqual(p3.zip, zipBody);
	assert.equal(p3.publicKey, null);

	// Corrupt CRX3 protobuf falls back to crxId: null instead of throwing.
	const corruptHeader = new Uint8Array([0x80, 0x80, 0x80, 0x80]);
	const corruptCrx3 = concat([
		enc.encode('Cr24'),
		u32(3),
		u32(corruptHeader.length),
		corruptHeader,
		zipBody,
	]);
	assert.equal(parseCrx(corruptCrx3).crxId, null);

	// Truncated CRX3 and unsupported CRX version throw.
	assert.throws(
		() =>
			parseCrx(
				concat([enc.encode('Cr24'), u32(3), u32(100), new Uint8Array(8)]),
			),
		/truncated crx3 header/,
	);
	assert.throws(
		() => parseCrx(concat([enc.encode('Cr24'), u32(9), new Uint8Array(8)])),
		/version 9; STomp reads versions 2 and 3/,
	);
});
