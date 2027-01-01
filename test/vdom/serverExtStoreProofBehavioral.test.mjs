import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { verifyStorePackage } = await loadModule(
	'src/server/extensions/storeProof.ts',
);

const ERR = /Invalid Chrome Web Store package signature/;

function crxHeader(headerBytes, zipBytes = new Uint8Array([0x50, 0x4b, 3, 4])) {
	const out = new Uint8Array(12 + headerBytes.length + zipBytes.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, 0x34327243, true); // Cr24
	view.setUint32(4, 3, true);
	view.setUint32(8, headerBytes.length, true);
	out.set(headerBytes, 12);
	out.set(zipBytes, 12 + headerBytes.length);
	return out;
}

describe('src/server/extensions/storeProof verifyStorePackage', () => {
	const expectedId = 'a'.repeat(32);

	test('rejects truncated, bad magic, wrong version, and out-of-bounds header length', async () => {
		await assert.rejects(
			() => verifyStorePackage(new Uint8Array(4), expectedId),
			ERR,
		);

		const badMagic = crxHeader(new Uint8Array(4));
		badMagic[0] = 0x00;
		await assert.rejects(() => verifyStorePackage(badMagic, expectedId), ERR);

		const badVersion = crxHeader(new Uint8Array(4));
		badVersion[4] = 2;
		await assert.rejects(() => verifyStorePackage(badVersion, expectedId), ERR);

		const tooLong = new Uint8Array(16);
		const view = new DataView(tooLong.buffer);
		view.setUint32(0, 0x34327243, true);
		view.setUint32(4, 3, true);
		view.setUint32(8, 100, true);
		await assert.rejects(() => verifyStorePackage(tooLong, expectedId), ERR);
	});

	test('rejects embedded ZIP EOCD marker and missing proofs in CRX3 header', async () => {
		const withEocd = crxHeader(new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
		await assert.rejects(() => verifyStorePackage(withEocd, expectedId), ERR);

		// Valid SignedData (field 10000 -> varint tag 80002 = 0x82 0xF1 0x04,
		// length 18) containing crx_id (field 1 = 0x0a, length 16, zeros -> id 'a'*32),
		// with no developer or publisher proofs.
		const signed = new Uint8Array(18);
		signed[0] = 0x0a;
		signed[1] = 16;
		const proto = new Uint8Array(4 + signed.length);
		proto[0] = 0x82;
		proto[1] = 0xf1;
		proto[2] = 0x04;
		proto[3] = signed.length;
		proto.set(signed, 4);
		await assert.rejects(
			() => verifyStorePackage(crxHeader(proto), expectedId),
			ERR,
		);
		await assert.rejects(
			() => verifyStorePackage(crxHeader(proto), 'b'.repeat(32)),
			ERR,
		);
	});
});
