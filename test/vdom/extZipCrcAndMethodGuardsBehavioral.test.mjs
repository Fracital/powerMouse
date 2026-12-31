import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadZip() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { readZip } from './src/extensions/zip.ts';`,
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

function buildZip({
	name,
	body = new Uint8Array(),
	flags = 0,
	method = 0,
	compressedSize = body.length,
	size = body.length,
	localSig = 0x04034b50,
	localExtraLen = 0,
	eocdCount = 1,
	eocdOffset = null,
}) {
	const nameBytes = enc.encode(name);
	const local = new Uint8Array(
		30 + nameBytes.length + localExtraLen + body.length,
	);
	const lv = new DataView(local.buffer);
	lv.setUint32(0, localSig, true);
	lv.setUint16(4, 20, true);
	lv.setUint16(6, flags, true);
	lv.setUint16(8, method, true);
	lv.setUint32(18, compressedSize, true);
	lv.setUint32(22, size, true);
	lv.setUint16(26, nameBytes.length, true);
	lv.setUint16(28, localExtraLen, true);
	local.set(nameBytes, 30);
	local.set(body, 30 + nameBytes.length + localExtraLen);

	const cd = new Uint8Array(46 + nameBytes.length);
	const cv = new DataView(cd.buffer);
	cv.setUint32(0, 0x02014b50, true);
	cv.setUint16(8, flags, true);
	cv.setUint16(10, method, true);
	cv.setUint32(20, compressedSize, true);
	cv.setUint32(24, size, true);
	cv.setUint16(28, nameBytes.length, true);
	cv.setUint32(42, 0, true);
	cd.set(nameBytes, 46);

	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(10, eocdCount, true);
	ev.setUint32(12, cd.length, true);
	ev.setUint32(16, eocdOffset ?? local.length, true);

	const out = new Uint8Array(local.length + cd.length + eocd.length);
	out.set(local, 0);
	out.set(cd, local.length);
	out.set(eocd, local.length + cd.length);
	return out;
}

test('readZip rejects short buffers, missing EOCD, ZIP64, encrypted entries, and unsupported methods', async () => {
	const { readZip } = await loadZip();

	assert.throws(() => readZip(new Uint8Array(10)), /it is not a zip archive/);
	assert.throws(() => readZip(new Uint8Array(40)), /it is not a zip archive/);
	assert.throws(
		() => readZip(buildZip({ name: 'a.txt', eocdCount: 0xffff })),
		/ZIP64 archives are not supported/,
	);
	assert.throws(
		() => readZip(buildZip({ name: 'a.txt', eocdOffset: 0xffffffff })),
		/ZIP64 archives are not supported/,
	);
	assert.throws(
		() => readZip(buildZip({ name: 'big.bin', compressedSize: 0xffffffff })),
		/ZIP64 archives are not supported/,
	);
	assert.throws(
		() => readZip(buildZip({ name: 'secret.txt', flags: 1 })),
		/secret\.txt is encrypted/,
	);
	assert.throws(
		() => readZip(buildZip({ name: 'bzip.bin', method: 12 })),
		/bzip\.bin uses unsupported compression 12/,
	);
});

test('readZip skips directories, validates local headers/truncation, and clones stored reads', async () => {
	const { readZip } = await loadZip();

	assert.deepEqual(readZip(buildZip({ name: 'dir/' })), []);

	const badLocal = readZip(buildZip({ name: 'bad.txt', localSig: 0xdeadbeef }));
	await assert.rejects(badLocal[0].read(), /its zip entry bad\.txt is corrupt/);

	const truncated = readZip(
		buildZip({ name: 'cut.txt', body: enc.encode('hi'), compressedSize: 999 }),
	);
	await assert.rejects(
		truncated[0].read(),
		/its zip entry cut\.txt is truncated/,
	);

	const archive = buildZip({ name: 'ok.txt', body: enc.encode('hello') });
	const [entry] = readZip(archive);
	const data = await entry.read();
	assert.equal(new TextDecoder().decode(data), 'hello');
	// Mutating returned bytes does not mutate source archive.
	data[0] = 0x58;
	assert.equal(new TextDecoder().decode(await entry.read()), 'hello');
});
