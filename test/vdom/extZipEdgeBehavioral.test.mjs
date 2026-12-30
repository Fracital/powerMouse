import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

function buildZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const e of entries) {
		const nameBytes = Buffer.from(e.name, 'utf8');
		const data = e.data ?? Buffer.alloc(0);
		const method = e.method ?? 0;
		const flags = e.flags ?? 0;
		const size = e.size ?? data.length;
		const localSig = e.localSig ?? 0x04034b50;
		const local = Buffer.alloc(30 + nameBytes.length + data.length);
		local.writeUInt32LE(localSig, 0);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(size, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		nameBytes.copy(local, 30);
		data.copy(local, 30 + nameBytes.length);
		locals.push(local);

		const central = Buffer.alloc(46 + nameBytes.length);
		central.writeUInt32LE(e.centralSig ?? 0x02014b50, 0);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(e.compressedSize ?? data.length, 20);
		central.writeUInt32LE(size, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBytes.copy(central, 46);
		centrals.push(central);
		offset += local.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return new Uint8Array(Buffer.concat([...locals, cdBuf, eocd]));
}

test('readZip reads deflated entries and skips directories', async () => {
	const { readZip } = await loadZip();
	const raw = Buffer.from('hello deflated zip world');
	const zip = buildZip([
		{ name: 'dir/', data: Buffer.alloc(0) },
		{
			name: 'dir/hello.txt',
			method: 8,
			data: deflateRawSync(raw),
			size: raw.length,
		},
	]);
	const entries = readZip(zip);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, 'dir/hello.txt');
	assert.equal(entries[0].method, 8);
	const out = await entries[0].read();
	assert.equal(Buffer.from(out).toString('utf8'), 'hello deflated zip world');
});

test('readZip rejects short, corrupt, encrypted, ZIP64, unsupported-method, and truncated archives', async () => {
	const { readZip } = await loadZip();

	assert.throws(() => readZip(new Uint8Array(10)), /not a zip archive/);
	assert.throws(() => readZip(new Uint8Array(32)), /not a zip archive/);

	// ZIP64 EOCD entry count.
	const z64 = buildZip([]);
	new DataView(z64.buffer).setUint16(10, 0xffff, true);
	assert.throws(() => readZip(z64), /ZIP64/);

	// Corrupt central directory signature.
	assert.throws(
		() => readZip(buildZip([{ name: 'a', centralSig: 0x11223344 }])),
		/central directory is corrupt/,
	);

	// Encrypted entry.
	assert.throws(
		() => readZip(buildZip([{ name: 'secret.txt', flags: 1 }])),
		/is encrypted/,
	);

	// Unsupported compression method.
	assert.throws(
		() => readZip(buildZip([{ name: 'bzip.bin', method: 12 }])),
		/unsupported compression 12/,
	);

	// Corrupt local header signature.
	const badLocal = readZip(
		buildZip([{ name: 'bad.txt', localSig: 0xdeadbeef }]),
	);
	await assert.rejects(() => badLocal[0].read(), /is corrupt/);

	// Truncated entry data.
	const trunc = readZip(
		buildZip([
			{ name: 'trunc.txt', data: Buffer.from('ab'), compressedSize: 999 },
		]),
	);
	await assert.rejects(() => trunc[0].read(), /is truncated/);
});
