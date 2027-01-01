import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/extensions/zip.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { readZip } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#ext-zip-w758`
);

const enc = new TextEncoder();
const dec = new TextDecoder();

function buildZip(files, options = {}) {
	const locals = [];
	const centrals = [];
	let offset = 0;

	for (const file of files) {
		const nameBytes = enc.encode(file.name);
		const raw = file.data ?? new Uint8Array(0);
		const localExtra = file.localExtra ?? new Uint8Array(0);
		const centralExtra = file.centralExtra ?? new Uint8Array(0);
		const comment = file.comment ?? new Uint8Array(0);

		const local = new Uint8Array(
			30 + nameBytes.length + localExtra.length + raw.length,
		);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, file.localSig ?? 0x04034b50, true);
		lv.setUint16(8, file.flags ?? 0, true);
		lv.setUint16(10, file.method ?? 0, true);
		lv.setUint32(18, file.compressedSize ?? raw.length, true);
		lv.setUint32(22, file.size ?? raw.length, true);
		lv.setUint16(26, nameBytes.length, true);
		lv.setUint16(28, localExtra.length, true);
		local.set(nameBytes, 30);
		local.set(localExtra, 30 + nameBytes.length);
		local.set(raw, 30 + nameBytes.length + localExtra.length);
		locals.push(local);

		const central = new Uint8Array(
			46 + nameBytes.length + centralExtra.length + comment.length,
		);
		const cv = new DataView(central.buffer);
		cv.setUint32(0, file.centralSig ?? 0x02014b50, true);
		cv.setUint16(8, file.flags ?? 0, true);
		cv.setUint16(10, file.method ?? 0, true);
		cv.setUint32(20, file.compressedSize ?? raw.length, true);
		cv.setUint32(24, file.size ?? raw.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint16(30, centralExtra.length, true);
		cv.setUint16(32, comment.length, true);
		cv.setUint32(42, file.localOffset ?? offset, true);
		central.set(nameBytes, 46);
		central.set(centralExtra, 46 + nameBytes.length);
		central.set(comment, 46 + nameBytes.length + centralExtra.length);
		centrals.push(central);
		offset += local.length;
	}

	const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
	const archiveComment = options.comment ?? new Uint8Array(0);
	const eocd = new Uint8Array(22 + archiveComment.length);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(10, options.count ?? files.length, true);
	ev.setUint32(12, options.centralSize ?? centralSize, true);
	ev.setUint32(16, options.centralOffset ?? offset, true);
	ev.setUint16(20, archiveComment.length, true);
	eocd.set(archiveComment, 22);

	const out = new Uint8Array(offset + centralSize + eocd.length);
	let at = 0;
	for (const part of [...locals, ...centrals, eocd]) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

test('readZip extracts stored and deflate entries and skips directories', async () => {
	const helloBytes = enc.encode('hello world');
	const deflateSrc = enc.encode('repeat repeat repeat repeat!');
	const deflated = new Uint8Array(deflateRawSync(deflateSrc));
	const archive = buildZip(
		[
			{ name: 'dir/', data: new Uint8Array(0) },
			{
				name: 'hello.txt',
				method: 0,
				data: helloBytes,
				localExtra: new Uint8Array([1, 2, 3]),
				centralExtra: new Uint8Array([4, 5]),
			},
			{
				name: 'packed.txt',
				method: 8,
				data: deflated,
				compressedSize: deflated.length,
				size: deflateSrc.length,
			},
		],
		{ comment: enc.encode('ext') },
	);

	const entries = readZip(archive);
	assert.equal(entries.length, 2);

	assert.equal(entries[0].name, 'hello.txt');
	assert.equal(entries[0].method, 0);
	assert.equal(entries[0].compressedSize, helloBytes.length);
	assert.equal(entries[0].size, helloBytes.length);
	assert.equal(entries[0].dataOffset(), 34 + 30 + 'hello.txt'.length + 3);
	const out0 = await entries[0].read();
	assert.equal(dec.decode(out0), 'hello world');
	out0[0] = 0x58;
	assert.equal(dec.decode(await entries[0].read()), 'hello world');

	assert.equal(entries[1].name, 'packed.txt');
	assert.equal(entries[1].method, 8);
	assert.equal(entries[1].compressedSize, deflated.length);
	assert.equal(entries[1].size, deflateSrc.length);
	assert.equal(dec.decode(await entries[1].read()), dec.decode(deflateSrc));
});

test('readZip rejects too-short, non-zip, encrypted, and ZIP64 archives', () => {
	assert.throws(() => readZip(new Uint8Array(21)), /it is not a zip archive/);
	assert.throws(() => readZip(new Uint8Array(64)), /it is not a zip archive/);

	const encrypted = buildZip([
		{ name: 'secret.txt', flags: 1, data: enc.encode('x') },
	]);
	assert.throws(() => readZip(encrypted), /secret\.txt is encrypted/);

	const zip64Count = buildZip([], { count: 0xffff });
	assert.throws(() => readZip(zip64Count), /ZIP64 archives are not supported/);

	const zip64Offset = buildZip([], { centralOffset: 0xffffffff });
	assert.throws(() => readZip(zip64Offset), /ZIP64 archives are not supported/);

	const zip64Entry = buildZip([
		{ name: 'big.bin', compressedSize: 0xffffffff, data: new Uint8Array(0) },
	]);
	assert.throws(() => readZip(zip64Entry), /ZIP64 archives are not supported/);

	const unsupportedMethod = buildZip([
		{ name: 'old.bin', method: 12, data: enc.encode('abc') },
	]);
	assert.throws(
		() => readZip(unsupportedMethod),
		/old\.bin uses unsupported compression 12/,
	);
});

test('readZip rejects corrupt central directory, local header, and truncated entry data', async () => {
	const badCentral = buildZip([
		{ name: 'a.txt', centralSig: 0x12345678, data: enc.encode('a') },
	]);
	assert.throws(
		() => readZip(badCentral),
		/its zip central directory is corrupt/,
	);

	const badLocal = buildZip([
		{ name: 'b.txt', localSig: 0xdeadbeef, data: enc.encode('b') },
	]);
	const [badEntry] = readZip(badLocal);
	assert.throws(() => badEntry.dataOffset(), /its zip entry b\.txt is corrupt/);

	const truncated = buildZip([
		{ name: 'c.txt', data: enc.encode('hi'), compressedSize: 9999 },
	]);
	const [truncEntry] = readZip(truncated);
	await assert.rejects(
		() => truncEntry.read(),
		/its zip entry c\.txt is truncated/,
	);
});
