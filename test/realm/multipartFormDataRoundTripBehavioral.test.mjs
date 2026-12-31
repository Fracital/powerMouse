import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w541-beh-'));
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

test('VirtualRequest and VirtualResponse round-trip multipart FormData and escape header params', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const fd = new mod.VirtualFormData();
		fd.append('field"1\r\n', 'hello\r\nworld');
		fd.append(
			'typed',
			new mod.VirtualFile(['{"k":1}'], 'a"b\nc.json', {
				type: 'application/json',
			}),
		);
		fd.append('untyped', new mod.VirtualFile(['raw'], 'data.bin'));

		const req = new mod.VirtualRequest('https://app.example/upload', {
			method: 'POST',
			body: fd,
		});
		assert.ok(
			req.headers
				.get('content-type')
				.startsWith('multipart/form-data; boundary='),
		);

		const rawText = await req.clone().text();
		assert.ok(rawText.includes('name="field%221%0D%0A"'));
		assert.ok(rawText.includes('filename="a%22b%0Ac.json"'));
		assert.ok(rawText.includes('Content-Type: application/octet-stream'));

		const parsed = await req.formData();
		assert.equal(parsed.get('field%221%0D%0A'), 'hello\r\nworld');

		const typed = parsed.get('typed');
		assert.ok(typed instanceof mod.VirtualFile);
		assert.equal(typed.name, 'a%22b%0Ac.json');
		assert.equal(typed.type, 'application/json');
		assert.equal(await typed.text(), '{"k":1}');

		const untyped = parsed.get('untyped');
		assert.ok(untyped instanceof mod.VirtualFile);
		assert.equal(untyped.type, 'application/octet-stream');
		assert.equal(await untyped.text(), 'raw');
	} finally {
		await cleanup();
	}
});
