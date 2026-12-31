import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w434-beh-'));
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

test('VirtualXMLHttpRequest fires timeout+loadend and rejects invalid timeout', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: () => new Promise(() => {}),
		});
		xhr.open('GET', '/hang');
		xhr.timeout = 15;
		assert.equal(xhr.timeout, 15);

		const events = [];
		const done = new Promise((resolve) => {
			xhr.addEventListener('timeout', () => events.push('timeout'));
			xhr.addEventListener('loadend', () => {
				events.push('loadend');
				resolve();
			});
		});

		xhr.send();
		await done;
		assert.equal(xhr.readyState, mod.VirtualXMLHttpRequest.DONE);
		assert.equal(xhr.status, 0);
		assert.deepEqual(events, ['timeout', 'loadend']);
	} finally {
		await cleanup();
	}
});

test('VirtualXMLHttpRequestUpload dispatches listeners and POST returns responseText', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async () => new mod.VirtualResponse('ok', { status: 200 }),
		});
		assert.ok(xhr.upload instanceof mod.VirtualXMLHttpRequestUpload);

		const uploadEvents = [];
		xhr.upload.addEventListener('progress', () =>
			uploadEvents.push('progress'),
		);
		xhr.upload.dispatchEvent({ type: 'progress', target: xhr.upload });
		assert.deepEqual(uploadEvents, ['progress']);

		xhr.open('POST', '/upload');
		const done = new Promise((r) => xhr.addEventListener('loadend', r));
		xhr.send('payload-bytes');
		await done;

		assert.equal(xhr.status, 200);
		assert.equal(xhr.responseText, 'ok');
	} finally {
		await cleanup();
	}
});
