import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

function u16(v) {
	return [v & 0xff, (v >>> 8) & 0xff];
}

function u32(v) {
	return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function buildZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const { name, method, data, size } of entries) {
		const nameBytes = new TextEncoder().encode(name);
		const local = new Uint8Array([
			...u32(0x04034b50),
			...u16(20),
			...u16(0),
			...u16(method),
			...u16(0),
			...u16(0),
			...u32(0),
			...u32(data.length),
			...u32(size),
			...u16(nameBytes.length),
			...u16(0),
			...nameBytes,
			...data,
		]);
		const central = new Uint8Array([
			...u32(0x02014b50),
			...u16(20),
			...u16(20),
			...u16(0),
			...u16(method),
			...u16(0),
			...u16(0),
			...u32(0),
			...u32(data.length),
			...u32(size),
			...u16(nameBytes.length),
			...u16(0),
			...u16(0),
			...u16(0),
			...u16(0),
			...u32(0),
			...u32(offset),
			...nameBytes,
		]);
		locals.push(local);
		centrals.push(central);
		offset += local.length;
	}
	const cdSize = centrals.reduce((n, b) => n + b.length, 0);
	const eocd = new Uint8Array([
		...u32(0x06054b50),
		...u16(0),
		...u16(0),
		...u16(entries.length),
		...u16(entries.length),
		...u32(cdSize),
		...u32(offset),
		...u16(0),
	]);
	const total = offset + cdSize + eocd.length;
	const out = new Uint8Array(total);
	let at = 0;
	for (const b of [...locals, ...centrals, eocd]) {
		out.set(b, at);
		at += b.length;
	}
	return out;
}

function writeVarint(n) {
	const out = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return out;
}

test('readZip reads stored and deflate-raw entries and rejects truncated buffers', async () => {
	const { readZip } = await load('src/extensions/zip.ts');

	const rawStored = new TextEncoder().encode('hello stored');
	const rawDeflate = new TextEncoder().encode('hello deflate '.repeat(10));
	const deflated = new Uint8Array(
		await new Response(
			new Blob([rawDeflate])
				.stream()
				.pipeThrough(new CompressionStream('deflate-raw')),
		).arrayBuffer(),
	);

	const zip = buildZip([
		{ name: 'a.txt', method: 0, data: rawStored, size: rawStored.length },
		{ name: 'b.txt', method: 8, data: deflated, size: rawDeflate.length },
	]);
	const entries = readZip(zip);
	assert.equal(entries.length, 2);
	assert.equal(
		new TextDecoder().decode(await entries[0].read()),
		'hello stored',
	);
	assert.equal(
		new TextDecoder().decode(await entries[1].read()),
		'hello deflate '.repeat(10),
	);

	assert.throws(() => readZip(new Uint8Array(10)), /not a zip archive/);
});

test('crx parses idFromBytes, idFromText, plain zip, CRX2, CRX3 signed_header_data, and rejects unsupported versions', async () => {
	const { idFromBytes, idFromText, EXTENSION_ID, parseCrx } = await load(
		'src/extensions/crx.ts',
	);

	assert.equal(idFromBytes(new Uint8Array(16).fill(0x00)), 'a'.repeat(32));
	assert.equal(idFromBytes(new Uint8Array(16).fill(0xff)), 'p'.repeat(32));
	assert.match(await idFromText('sample-extension'), EXTENSION_ID);

	const plain = new Uint8Array([1, 2, 3, 4]);
	const pass = parseCrx(plain);
	assert.equal(pass.zip, plain);
	assert.equal(pass.crxId, null);
	assert.equal(pass.publicKey, null);

	// CRX2: magic + version(2) + keyLen(4) + sigLen(2) + key + sig + zip
	const crx2 = new Uint8Array([
		0x43,
		0x72,
		0x32,
		0x34,
		...u32(2),
		...u32(4),
		...u32(2),
		10,
		11,
		12,
		13,
		20,
		21,
		99,
		100,
	]);
	const p2 = parseCrx(crx2);
	assert.deepEqual([...p2.publicKey], [10, 11, 12, 13]);
	assert.deepEqual([...p2.zip], [99, 100]);

	// CRX3: SignedData field 1 (crx_id) inside CrxFileHeader field 10000 (signed_header_data)
	const idBytes = new Uint8Array(16).fill(0x11);
	const signedData = new Uint8Array([0x0a, idBytes.length, ...idBytes]);
	const header = new Uint8Array([
		...writeVarint(10000 * 8 + 2),
		...writeVarint(signedData.length),
		...signedData,
	]);
	const crx3 = new Uint8Array([
		0x43,
		0x72,
		0x32,
		0x34,
		...u32(3),
		...u32(header.length),
		...header,
		7,
		8,
		9,
	]);
	const p3 = parseCrx(crx3);
	assert.equal(p3.crxId, idFromBytes(idBytes));
	assert.deepEqual([...p3.zip], [7, 8, 9]);

	const crx9 = new Uint8Array([
		0x43,
		0x72,
		0x32,
		0x34,
		...u32(9),
		...u32(0),
		...u32(0),
	]);
	assert.throws(() => parseCrx(crx9), /version/i);
});
