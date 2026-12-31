import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

function crxHeader(version, field8, field12, tail) {
	const buf = new Uint8Array(16 + tail.length);
	buf[0] = 0x43;
	buf[1] = 0x72;
	buf[2] = 0x32;
	buf[3] = 0x34;
	const view = new DataView(buf.buffer);
	view.setUint32(4, version, true);
	view.setUint32(8, field8, true);
	view.setUint32(12, field12, true);
	buf.set(tail, 16);
	return buf;
}

test('idFromBytes, idFromKey, and idFromText produce deterministic Chrome extension ids', async () => {
	const bytes = new Uint8Array(32).fill(0xab);
	assert.equal(mod.idFromBytes(bytes), 'kl'.repeat(16));
	const fromText = await mod.idFromText('my-ext.zip');
	assert.match(fromText, mod.EXTENSION_ID);
	assert.equal(
		fromText,
		await mod.idFromKey(new TextEncoder().encode('my-ext.zip')),
	);
});

test('parseCrx passes through zip, parses CRX2, tolerates corrupt CRX3 protobuf, and rejects bad headers', () => {
	const plain = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01]);
	assert.equal(mod.isCrx(plain), false);
	assert.deepEqual(mod.parseCrx(plain), {
		zip: plain,
		crxId: null,
		publicKey: null,
	});

	const key = new Uint8Array([1, 2, 3]);
	const sig = new Uint8Array([4, 5]);
	const zip = new Uint8Array([0x50, 0x4b, 0x05, 0x06]);
	const crx2 = crxHeader(
		2,
		key.length,
		sig.length,
		new Uint8Array([...key, ...sig, ...zip]),
	);
	const p2 = mod.parseCrx(crx2);
	assert.equal(p2.crxId, null);
	assert.deepEqual(p2.publicKey, key);
	assert.deepEqual(p2.zip, zip);

	assert.throws(
		() => mod.parseCrx(crxHeader(2, 10, 10, new Uint8Array(4))),
		/truncated crx2 header/,
	);
	assert.throws(
		() => mod.parseCrx(crxHeader(3, 50, 0, new Uint8Array(4))),
		/truncated crx3 header/,
	);
	assert.throws(
		() => mod.parseCrx(crxHeader(4, 0, 0, new Uint8Array(0))),
		/version 4/,
	);

	// Corrupt CRX3 protobuf header still returns zip with crxId: null
	const badProto = new Uint8Array([
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
	]);
	const crx3 = new Uint8Array(12 + badProto.length + zip.length);
	crx3.set([0x43, 0x72, 0x32, 0x34], 0);
	const v3 = new DataView(crx3.buffer);
	v3.setUint32(4, 3, true);
	v3.setUint32(8, badProto.length, true);
	crx3.set(badProto, 12);
	crx3.set(zip, 12 + badProto.length);
	const p3 = mod.parseCrx(crx3);
	assert.equal(p3.crxId, null);
	assert.deepEqual(p3.zip, zip);
});
