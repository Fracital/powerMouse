import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/extensions/crx.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { EXTENSION_ID, idFromBytes, idFromKey, idFromText, isCrx, parseCrx } =
	await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#ext-crx-w759`
	);

function encodeVarint(value) {
	const out = [];
	let v = value;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return new Uint8Array(out);
}

function encodeLengthDelimited(field, payload) {
	const tag = encodeVarint(field * 8 + 2);
	const len = encodeVarint(payload.length);
	const out = new Uint8Array(tag.length + len.length + payload.length);
	out.set(tag, 0);
	out.set(len, tag.length);
	out.set(payload, tag.length + len.length);
	return out;
}

function concatBytes(parts) {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

function buildCrx2(publicKey, signature, zip) {
	const header = new Uint8Array(16);
	header.set([0x43, 0x72, 0x32, 0x34], 0);
	const view = new DataView(header.buffer);
	view.setUint32(4, 2, true);
	view.setUint32(8, publicKey.length, true);
	view.setUint32(12, signature.length, true);
	return concatBytes([header, publicKey, signature, zip]);
}

function buildCrx3(headerBytes, zip) {
	const prefix = new Uint8Array(12);
	prefix.set([0x43, 0x72, 0x32, 0x34], 0);
	const view = new DataView(prefix.buffer);
	view.setUint32(4, 3, true);
	view.setUint32(8, headerBytes.length, true);
	return concatBytes([prefix, headerBytes, zip]);
}

test('idFromBytes, idFromKey, idFromText, and isCrx follow Chrome id and magic rules', async () => {
	const raw = new Uint8Array(20);
	for (let i = 0; i < raw.length; i++) raw[i] = i;
	const id = idFromBytes(raw);
	assert.equal(id.length, 32);
	assert.match(id, EXTENSION_ID);
	assert.equal(id, 'aaabacadaeafagahaiajakalamanaoap');

	assert.equal(idFromBytes(new Uint8Array([0x0f, 0xf0])), 'appa');
	const fromKey = await idFromKey(new Uint8Array([1, 2, 3, 4]));
	assert.match(fromKey, EXTENSION_ID);
	assert.equal(fromKey, await idFromKey(new Uint8Array([1, 2, 3, 4])));

	const fromText = await idFromText('demo-extension.zip');
	assert.match(fromText, EXTENSION_ID);
	assert.equal(fromText, await idFromText('demo-extension.zip'));

	assert.equal(isCrx(new Uint8Array([0x43, 0x72, 0x32, 0x34])), false);
	assert.equal(isCrx(new Uint8Array(16)), false);
	const magic = new Uint8Array(16);
	magic.set([0x43, 0x72, 0x32, 0x34], 0);
	assert.equal(isCrx(magic), true);
});

test('parseCrx handles plain zip passthrough, CRX2 extraction, and CRX3 signed_header_data', () => {
	const plainZip = new Uint8Array([
		0x50,
		0x4b,
		0x05,
		0x06,
		...new Uint8Array(18),
	]);
	const pass = parseCrx(plainZip);
	assert.equal(pass.zip, plainZip);
	assert.equal(pass.crxId, null);
	assert.equal(pass.publicKey, null);

	const pubKey = new Uint8Array([10, 20, 30, 40]);
	const sig = new Uint8Array([50, 60]);
	const zipPayload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]);
	const crx2 = buildCrx2(pubKey, sig, zipPayload);
	const parsed2 = parseCrx(crx2);
	assert.deepEqual(parsed2.publicKey, pubKey);
	assert.deepEqual(parsed2.zip, zipPayload);
	assert.equal(parsed2.crxId, null);

	const rawId = new Uint8Array(16);
	for (let i = 0; i < 16; i++) rawId[i] = i * 17;
	const signedData = concatBytes([
		encodeVarint(2 * 8 + 0),
		encodeVarint(1234),
		encodeLengthDelimited(1, rawId),
	]);
	const crx3Header = concatBytes([
		encodeVarint(1 * 8 + 5),
		new Uint8Array([1, 2, 3, 4]),
		encodeVarint(2 * 8 + 1),
		new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
		encodeLengthDelimited(10000, signedData),
	]);
	const crx3 = buildCrx3(crx3Header, zipPayload);
	const parsed3 = parseCrx(crx3);
	assert.equal(parsed3.crxId, idFromBytes(rawId));
	assert.deepEqual(parsed3.zip, zipPayload);
	assert.equal(parsed3.publicKey, null);
});

test('parseCrx rejects truncated CRX2/CRX3 headers, bad versions, and degrades corrupt CRX3 protobuf', () => {
	const trunc2 = new Uint8Array(16);
	trunc2.set([0x43, 0x72, 0x32, 0x34], 0);
	const tv2 = new DataView(trunc2.buffer);
	tv2.setUint32(4, 2, true);
	tv2.setUint32(8, 32, true);
	tv2.setUint32(12, 32, true);
	assert.throws(() => parseCrx(trunc2), /truncated crx2 header/);

	const trunc3 = new Uint8Array(16);
	trunc3.set([0x43, 0x72, 0x32, 0x34], 0);
	const tv3 = new DataView(trunc3.buffer);
	tv3.setUint32(4, 3, true);
	tv3.setUint32(8, 100, true);
	assert.throws(() => parseCrx(trunc3), /truncated crx3 header/);

	const v4 = new Uint8Array(16);
	v4.set([0x43, 0x72, 0x32, 0x34], 0);
	new DataView(v4.buffer).setUint32(4, 4, true);
	assert.throws(
		() => parseCrx(v4),
		/this \.crx is version 4; STomp reads versions 2 and 3/,
	);

	const badProto = new Uint8Array([0x80, 0x80, 0x80]);
	const zipPayload = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
	const parsedBad = parseCrx(buildCrx3(badProto, zipPayload));
	assert.equal(parsedBad.crxId, null);
	assert.deepEqual(parsedBad.zip, zipPayload);
});
