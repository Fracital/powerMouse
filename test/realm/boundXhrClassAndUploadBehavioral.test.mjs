import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w494-beh-'));
	const out = path.join(dir, 'wp.mjs');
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

test('createVirtualXMLHttpRequestClass binds defaults, allows overrides, and VirtualXMLHttpRequestUpload dispatches', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const calls = [];
		const Bound = mod.createVirtualXMLHttpRequestClass({
			baseURL: 'https://base.example/dir/',
			transport: async (req) => {
				calls.push(['default', req.url]);
				return new mod.VirtualResponse('ok', { status: 200 });
			},
		});

		const xhr1 = new Bound(null);
		xhr1.open('GET', 'page.txt', true);
		await new Promise((resolve) => {
			xhr1.onload = resolve;
			xhr1.send();
		});
		assert.equal(xhr1.responseText, 'ok');
		assert.deepEqual(calls, [['default', 'https://base.example/dir/page.txt']]);

		const overrideCalls = [];
		const xhr2 = new Bound({
			baseURL: 'https://other.example/',
			transport: async (req) => {
				overrideCalls.push(req.url);
				return new mod.VirtualResponse('alt', { status: 200 });
			},
		});
		xhr2.open('GET', 'x', true);
		await new Promise((resolve) => {
			xhr2.onload = resolve;
			xhr2.send();
		});
		assert.equal(xhr2.responseText, 'alt');
		assert.deepEqual(overrideCalls, ['https://other.example/x']);

		const upload = new mod.VirtualXMLHttpRequestUpload();
		let progressed = 0;
		upload.onprogress = () => {
			progressed += 1;
		};
		upload.dispatchEvent({
			type: 'progress',
			target: upload,
			currentTarget: upload,
			timeStamp: Date.now(),
		});
		assert.equal(progressed, 1);

		const EmptyBound = mod.createVirtualXMLHttpRequestClass(null);
		assert.ok(new EmptyBound(null) instanceof mod.VirtualXMLHttpRequest);
	} finally {
		await cleanup();
	}
});
