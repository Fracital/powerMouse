import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w542-beh-'));
	const out = path.join(dir, 'web.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualBodyMixin parses urlencoded/quoted-boundary formData, preserves blob type, and marks json errors used', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// application/x-www-form-urlencoded preserves duplicate keys.
		const urlEnc = new mod.VirtualResponse('a=1&b=two+words&a=3', {
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
		});
		const fd1 = await urlEnc.formData();
		assert.deepEqual(fd1.getAll('a'), ['1', '3']);
		assert.equal(fd1.get('b'), 'two words');

		// Quoted multipart boundary parses properly.
		const rawMp =
			'--qbound\r\n' +
			'Content-Disposition: form-data; name="k"\r\n\r\n' +
			'val\r\n' +
			'--qbound--\r\n';
		const mpRes = new mod.VirtualResponse(rawMp, {
			headers: { 'content-type': 'multipart/form-data; boundary="qbound"' },
		});
		const fd2 = await mpRes.formData();
		assert.equal(fd2.get('k'), 'val');

		// Unsupported content-type throws TypeError.
		const plain = new mod.VirtualResponse('nope', {
			headers: { 'content-type': 'text/plain' },
		});
		await assert.rejects(() => plain.formData(), TypeError);

		// Missing boundary throws TypeError.
		const noBound = new mod.VirtualResponse('nope', {
			headers: { 'content-type': 'multipart/form-data' },
		});
		await assert.rejects(() => noBound.formData(), TypeError);

		// blob() carries dynamic content-type header.
		const bRes = new mod.VirtualResponse('abc');
		bRes.headers.set('content-type', 'text/csv');
		const b = await bRes.blob();
		assert.ok(b instanceof mod.VirtualBlob);
		assert.equal(b.type, 'text/csv');
		assert.equal(await b.text(), 'abc');

		// Invalid JSON rejects with SyntaxError and still marks bodyUsed.
		const badJson = new mod.VirtualResponse('{bad');
		await assert.rejects(() => badJson.json(), SyntaxError);
		assert.equal(badJson.bodyUsed, true);
	} finally {
		await cleanup();
	}
});
