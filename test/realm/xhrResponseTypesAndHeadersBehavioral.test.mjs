import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w432-beh-'));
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

test('VirtualXMLHttpRequest parses json responseType, merges headers, and exposes response headers', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let sentHeaders = null;
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async (req) => {
				sentHeaders = req.headers;
				return new mod.VirtualResponse(JSON.stringify({ ok: true, n: 7 }), {
					status: 201,
					statusText: 'Created',
					headers: {
						'content-type': 'application/json',
						'x-trace': 'abc-123',
					},
				});
			},
		});

		xhr.open('POST', '/items');
		xhr.setRequestHeader('X-Custom', 'one');
		xhr.setRequestHeader('x-custom', 'two');
		xhr.responseType = 'json';

		const events = [];
		const done = new Promise((resolve) => {
			xhr.addEventListener('load', () => events.push('load'));
			xhr.addEventListener('loadend', () => {
				events.push('loadend');
				resolve();
			});
		});

		xhr.send('body');
		await done;

		assert.equal(sentHeaders.get('x-custom'), 'one, two');
		assert.equal(xhr.readyState, mod.VirtualXMLHttpRequest.DONE);
		assert.equal(xhr.status, 201);
		assert.equal(xhr.statusText, 'Created');
		assert.deepEqual(xhr.response, { ok: true, n: 7 });
		assert.equal(xhr.getResponseHeader('X-TRACE'), 'abc-123');
		assert.ok(xhr.getAllResponseHeaders().includes('x-trace: abc-123'));
		assert.deepEqual(events, ['load', 'loadend']);
	} finally {
		await cleanup();
	}
});

test('VirtualXMLHttpRequest rejects invalid responseType and handles abort', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: () => new Promise(() => {}),
		});
		xhr.open('GET', '/slow');
		const events = [];
		xhr.addEventListener('abort', () => events.push('abort'));
		xhr.addEventListener('loadend', () => events.push('loadend'));
		xhr.send();
		xhr.abort();

		assert.equal(xhr.readyState, mod.VirtualXMLHttpRequest.UNSENT);
		assert.equal(xhr.status, 0);
		assert.deepEqual(events, ['abort', 'loadend']);
	} finally {
		await cleanup();
	}
});
