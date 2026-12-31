import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					idFromBytes,
					isCrx,
					parseCrx,
				} from './src/extensions/crx.ts';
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

function encodeVarint(n) {
	const out = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return out;
}

function buildCrx3(headerBytes, zipBytes) {
	const out = new Uint8Array(12 + headerBytes.length + zipBytes.length);
	out.set([0x43, 0x72, 0x32, 0x34], 0);
	const view = new DataView(out.buffer);
	view.setUint32(4, 3, true);
	view.setUint32(8, headerBytes.length, true);
	out.set(headerBytes, 12);
	out.set(zipBytes, 12 + headerBytes.length);
	return out;
}

test('parseCrx skips protobuf wire types 0, 1, and 5 to extract CRX3 crxId', () => {
	const idBytes = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
	// SignedData: varint field 2, fixed64 field 3, fixed32 field 4, then field 1 (crx_id)
	const signedData = Uint8Array.from([
		(2 << 3) | 0,
		1,
		(3 << 3) | 1,
		0,
		0,
		0,
		0,
		0,
		0,
		0,
		0,
		(4 << 3) | 5,
		0,
		0,
		0,
		0,
		(1 << 3) | 2,
		16,
		...idBytes,
	]);
	// CrxFileHeader: field 10000 length-delimited SignedData
	const header = Uint8Array.from([
		...encodeVarint((10000 << 3) | 2),
		...encodeVarint(signedData.length),
		...signedData,
	]);
	const zip = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
	const crx = buildCrx3(header, zip);

	assert.equal(mod.isCrx(crx), true);
	const parsed = mod.parseCrx(crx);
	assert.equal(parsed.crxId, mod.idFromBytes(idBytes));
	assert.deepEqual(parsed.zip, zip);
});

test('parseCrx tolerates truncated/unknown protobuf wire types and rejects unsupported version', () => {
	const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
	// Wire type 3 (deprecated group) stops scanning gracefully -> crxId null.
	const badWire = buildCrx3(new Uint8Array([(1 << 3) | 3]), zip);
	assert.equal(mod.parseCrx(badWire).crxId, null);

	// Truncated fixed32 in header -> caught and crxId null.
	const truncFixed = buildCrx3(new Uint8Array([(1 << 3) | 5, 1, 2]), zip);
	assert.equal(mod.parseCrx(truncFixed).crxId, null);

	// Unsupported CRX version 4 throws.
	const v4 = new Uint8Array(16);
	v4.set([0x43, 0x72, 0x32, 0x34], 0);
	new DataView(v4.buffer).setUint32(4, 4, true);
	assert.throws(() => mod.parseCrx(v4), /version 4/);
});
