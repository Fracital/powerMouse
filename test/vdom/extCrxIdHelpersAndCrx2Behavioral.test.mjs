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

test('idFromBytes, idFromKey, and idFromText produce valid 32-char a-p extension IDs', async () => {
	assert.equal(mod.idFromBytes(new Uint8Array(16).fill(0x00)), 'a'.repeat(32));
	assert.equal(mod.idFromBytes(new Uint8Array(16).fill(0xff)), 'p'.repeat(32));

	const fromText = await mod.idFromText('demo-extension');
	assert.match(fromText, mod.EXTENSION_ID);
	assert.equal(fromText, await mod.idFromText('demo-extension'));

	const fromKey = await mod.idFromKey(
		new TextEncoder().encode('demo-extension'),
	);
	assert.equal(fromKey, fromText);
});

test('parseCrx passes through plain zip, splits CRX2 key/zip, and rejects truncated CRX2', () => {
	const plain = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
	assert.equal(mod.isCrx(plain), false);
	assert.deepEqual(mod.parseCrx(plain), {
		zip: plain,
		crxId: null,
		publicKey: null,
	});

	const pub = new Uint8Array([1, 2, 3, 4]);
	const sig = new Uint8Array([5, 6]);
	const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
	const crx2 = new Uint8Array(16 + pub.length + sig.length + zip.length);
	crx2.set([0x43, 0x72, 0x32, 0x34], 0);
	const dv = new DataView(crx2.buffer);
	dv.setUint32(4, 2, true);
	dv.setUint32(8, pub.length, true);
	dv.setUint32(12, sig.length, true);
	crx2.set(pub, 16);
	crx2.set(sig, 16 + pub.length);
	crx2.set(zip, 16 + pub.length + sig.length);

	const parsed = mod.parseCrx(crx2);
	assert.equal(parsed.crxId, null);
	assert.deepEqual(parsed.publicKey, pub);
	assert.deepEqual(parsed.zip, zip);

	const truncated = crx2.slice(0, 18);
	assert.throws(() => mod.parseCrx(truncated), /truncated crx2 header/);
});
