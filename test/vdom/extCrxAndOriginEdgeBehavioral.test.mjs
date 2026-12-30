import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { idFromBytes, idFromKey, idFromText, isCrx, parseCrx } from './src/extensions/crx.ts';
				export {
					chromeExtensionURL,
					cleanPath,
					displayExtensionOrigin,
					displayExtensionURL,
					extensionOfHost,
					extensionOfURL,
					resolveExtensionURL,
				} from './src/extensions/origin.ts';
			`,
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

function encodeVarint(n) {
	const out = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return Buffer.from(out);
}

function lengthDelimited(field, payload) {
	return Buffer.concat([
		encodeVarint(field * 8 + 2),
		encodeVarint(payload.length),
		payload,
	]);
}

test('parseCrx handles CRX2, CRX3 with signed_header_data crx_id, plain zip, and error cases', async () => {
	const { idFromBytes, idFromText, isCrx, parseCrx } = await loadModules();

	const plainZip = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
	assert.equal(isCrx(plainZip), false);
	assert.deepEqual(parseCrx(plainZip), {
		zip: plainZip,
		crxId: null,
		publicKey: null,
	});

	// CRX2 valid and truncated.
	const key = Buffer.from([1, 2, 3, 4]);
	const sig = Buffer.from([5, 6]);
	const zipBody = Buffer.from('ZIP2');
	const crx2 = Buffer.alloc(16 + key.length + sig.length + zipBody.length);
	crx2.write('Cr24', 0, 'ascii');
	crx2.writeUInt32LE(2, 4);
	crx2.writeUInt32LE(key.length, 8);
	crx2.writeUInt32LE(sig.length, 12);
	key.copy(crx2, 16);
	sig.copy(crx2, 16 + key.length);
	zipBody.copy(crx2, 16 + key.length + sig.length);
	const p2 = parseCrx(new Uint8Array(crx2));
	assert.equal(Buffer.from(p2.publicKey).equals(key), true);
	assert.equal(Buffer.from(p2.zip).toString('utf8'), 'ZIP2');

	const crx2Trunc = Buffer.alloc(16);
	crx2Trunc.write('Cr24', 0, 'ascii');
	crx2Trunc.writeUInt32LE(2, 4);
	crx2Trunc.writeUInt32LE(50, 8);
	assert.throws(() => parseCrx(new Uint8Array(crx2Trunc)), /truncated crx2/);

	// CRX3 with signed_header_data (field 10000) -> crx_id (field 1).
	const rawId = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
	const signedData = lengthDelimited(1, rawId);
	const header = lengthDelimited(10000, signedData);
	const zip3 = Buffer.from('ZIP3');
	const crx3 = Buffer.alloc(12 + header.length + zip3.length);
	crx3.write('Cr24', 0, 'ascii');
	crx3.writeUInt32LE(3, 4);
	crx3.writeUInt32LE(header.length, 8);
	header.copy(crx3, 12);
	zip3.copy(crx3, 12 + header.length);
	const p3 = parseCrx(new Uint8Array(crx3));
	assert.equal(p3.crxId, idFromBytes(rawId));
	assert.equal(Buffer.from(p3.zip).toString('utf8'), 'ZIP3');

	// Unsupported version.
	const crx9 = Buffer.alloc(16);
	crx9.write('Cr24', 0, 'ascii');
	crx9.writeUInt32LE(9, 4);
	assert.throws(() => parseCrx(new Uint8Array(crx9)), /version 9/);

	// Stable idFromText.
	const idA = await idFromText('pkg-a');
	assert.match(idA, /^[a-p]{32}$/);
	assert.equal(idA, await idFromText('pkg-a'));
	assert.notEqual(idA, await idFromText('pkg-b'));
});

test('origin helpers handle uppercase schemes, non-default ports, chromeExtensionURL, and cleanPath', async () => {
	const {
		chromeExtensionURL,
		cleanPath,
		displayExtensionOrigin,
		displayExtensionURL,
		extensionOfHost,
		extensionOfURL,
		resolveExtensionURL,
	} = await loadModules();

	const id = 'abcdefghijklmnopabcdefghijklmnop';
	assert.equal(extensionOfHost(`${id}.invalid`), id);
	assert.equal(extensionOfHost(`${id}.invalid.evil`), null);
	assert.equal(extensionOfURL(`HTTPS://${id}.invalid/a/b.js`), id);
	assert.equal(extensionOfURL(`https://${id}.invalid:8443/a.js`), null);
	assert.equal(
		extensionOfURL(`CHROME-EXTENSION://${id.toUpperCase()}/x.js`),
		id,
	);
	assert.equal(
		resolveExtensionURL(`CHROME-EXTENSION://${id.toUpperCase()}/x.js`),
		`https://${id}.invalid/x.js`,
	);
	assert.equal(
		displayExtensionURL(`https://${id}.invalid/a?x=1#h`),
		`chrome-extension://${id}/a?x=1#h`,
	);
	assert.equal(
		displayExtensionOrigin(`https://${id}.invalid`),
		`chrome-extension://${id}`,
	);
	assert.equal(
		displayExtensionOrigin('https://example.test'),
		'https://example.test',
	);
	assert.equal(
		chromeExtensionURL(id, '/a/../b.js?q=1#top'),
		`chrome-extension://${id}/b.js?q=1#top`,
	);
	assert.equal(cleanPath('/../../a/./b/../c.js?q=1#h'), 'a/c.js');
});
