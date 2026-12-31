import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStoreProof() {
	const outDir = join(
		tmpdir(),
		`stomp-store-proof-edge-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'storeProof.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/storeProof.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function encodeVarint(n) {
	const out = [];
	let v = n;
	do {
		let b = v & 0x7f;
		v = Math.floor(v / 128);
		if (v > 0) b |= 0x80;
		out.push(b);
	} while (v > 0);
	return out;
}

function encodeField(fieldNum, data) {
	const tag = encodeVarint((fieldNum << 3) | 2);
	const len = encodeVarint(data.length);
	const out = new Uint8Array(tag.length + len.length + data.length);
	out.set(tag, 0);
	out.set(len, tag.length);
	out.set(data, tag.length + len.length);
	return out;
}

function makeCrx3(headerBytes, zipBytes = new Uint8Array([1, 2, 3, 4])) {
	const out = new Uint8Array(12 + headerBytes.length + zipBytes.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, 0x34327243, true); // Cr24
	view.setUint32(4, 3, true); // version 3
	view.setUint32(8, headerBytes.length, true);
	out.set(headerBytes, 12);
	out.set(zipBytes, 12 + headerBytes.length);
	return out;
}

test('server extensions storeProof: rejects invalid headers, embedded ZIP markers, bad IDs, and untrusted signers', async () => {
	const { mod, cleanup } = await loadStoreProof();
	try {
		const id = 'a'.repeat(32);
		const msg = /Invalid Chrome Web Store package signature/;

		// Too short
		await assert.rejects(
			() => mod.verifyStorePackage(new Uint8Array(8), id),
			msg,
		);

		// Wrong magic
		const badMagic = new Uint8Array(20);
		badMagic[0] = 0x50;
		await assert.rejects(() => mod.verifyStorePackage(badMagic, id), msg);

		// Wrong version
		const badVer = makeCrx3(new Uint8Array([8, 0]));
		new DataView(badVer.buffer).setUint32(4, 2, true);
		await assert.rejects(() => mod.verifyStorePackage(badVer, id), msg);

		// Header end >= bytes.length (no ZIP payload)
		const noZip = new Uint8Array(16);
		const nv = new DataView(noZip.buffer);
		nv.setUint32(0, 0x34327243, true);
		nv.setUint32(4, 3, true);
		nv.setUint32(8, 4, true);
		await assert.rejects(() => mod.verifyStorePackage(noZip, id), msg);

		// Embedded ZIP EOCD markers inside header
		for (const sig of [
			[0x50, 0x4b, 0x05, 0x06],
			[0x50, 0x4b, 0x06, 0x07],
			[0x50, 0x4b, 0x06, 0x06],
		]) {
			const crx = makeCrx3(new Uint8Array([0, 0, ...sig, 0]));
			await assert.rejects(() => mod.verifyStorePackage(crx, id), msg);
		}

		// Mismatched crx_id inside field 10000 -> field 1
		const signedWrongId = encodeField(1, new Uint8Array(16).fill(0x11));
		const badIdHeader = encodeField(10000, signedWrongId);
		await assert.rejects(
			() => mod.verifyStorePackage(makeCrx3(badIdHeader), id),
			msg,
		);

		// Validly signed by a non-publisher ECDSA P-256 key -> still rejected
		const keyPair = await crypto.subtle.generateKey(
			{ name: 'ECDSA', namedCurve: 'P-256' },
			true,
			['sign', 'verify'],
		);
		const spki = new Uint8Array(
			await crypto.subtle.exportKey('spki', keyPair.publicKey),
		);
		const signed = encodeField(1, new Uint8Array(16)); // 'a'.repeat(32)
		const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]);
		const prefix = new TextEncoder().encode('CRX3 SignedData\0');
		const data = new Uint8Array(prefix.length + 4 + signed.length + zip.length);
		data.set(prefix, 0);
		new DataView(data.buffer).setUint32(prefix.length, signed.length, true);
		data.set(signed, prefix.length + 4);
		data.set(zip, prefix.length + 4 + signed.length);
		const sig = new Uint8Array(
			await crypto.subtle.sign(
				{ name: 'ECDSA', hash: 'SHA-256' },
				keyPair.privateKey,
				data,
			),
		);
		const proofBody = new Uint8Array(
			encodeField(1, spki).length + encodeField(2, sig).length,
		);
		const f1 = encodeField(1, spki);
		const f2 = encodeField(2, sig);
		proofBody.set(f1, 0);
		proofBody.set(f2, f1.length);
		const pf = encodeField(3, proofBody);
		const sf = encodeField(10000, signed);
		const header = new Uint8Array(pf.length + sf.length);
		header.set(pf, 0);
		header.set(sf, pf.length);
		await assert.rejects(
			() => mod.verifyStorePackage(makeCrx3(header, zip), id),
			msg,
		);
	} finally {
		cleanup();
	}
});
