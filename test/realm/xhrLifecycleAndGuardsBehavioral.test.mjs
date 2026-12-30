import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadWp() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w362-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const wp = await import(pathToFileURL(out).href);
	return {
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualXMLHttpRequest state transitions, request headers, and response reading', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const captured = [];
		const xhr = new wp.VirtualXMLHttpRequest({
			baseURL: 'https://xhr.example',
			transport: async (req) => {
				captured.push({
					url: req.url,
					method: req.method,
					header: req.headers.get('x-custom'),
				});
				return new wp.VirtualResponse('{"ok":true}', {
					status: 201,
					statusText: 'Created',
					headers: {
						'Content-Type': 'application/json',
						'X-Reply': 'yes',
					},
				});
			},
		});

		assert.equal(xhr.readyState, 0);
		assert.throws(
			() => xhr.setRequestHeader('X-Custom', 'early'),
			(err) => err.name === 'InvalidStateError',
		);

		xhr.open('post', '/api/save');
		assert.equal(xhr.readyState, 1);
		xhr.setRequestHeader('X-Custom', 'a');
		xhr.setRequestHeader('x-custom', 'b');
		xhr.responseType = 'json';

		const events = [];
		await new Promise((resolve) => {
			xhr.addEventListener('readystatechange', () =>
				events.push(xhr.readyState),
			);
			xhr.addEventListener('load', () => resolve());
			xhr.send('body');
		});

		assert.deepEqual(captured, [
			{
				url: 'https://xhr.example/api/save',
				method: 'POST',
				header: 'a, b',
			},
		]);
		assert.equal(xhr.status, 201);
		assert.equal(xhr.statusText, 'Created');
		assert.deepEqual(xhr.response, { ok: true });
		assert.equal(xhr.getResponseHeader('x-reply'), 'yes');
		assert.equal(xhr.getResponseHeader('missing'), null);
		assert.match(xhr.getAllResponseHeaders(), /x-reply: yes/i);
		assert.equal(events.includes(4), true);
	} finally {
		await cleanup();
	}
});

test('VirtualXMLHttpRequest abort resets state and fires abort event', async () => {
	const { wp, cleanup } = await loadWp();
	try {
		const xhr = new wp.VirtualXMLHttpRequest({
			baseURL: 'https://xhr.example',
			transport: async (_req) =>
				new Promise((_resolve) => {
					// intentionally pending until abort
				}),
		});
		xhr.open('GET', '/slow');
		const aborted = new Promise((resolve) => {
			xhr.addEventListener('abort', () => resolve(true));
		});
		xhr.send();
		xhr.abort();
		assert.equal(await aborted, true);
		assert.equal(xhr.readyState, 0);
		assert.equal(xhr.status, 0);
	} finally {
		await cleanup();
	}
});
