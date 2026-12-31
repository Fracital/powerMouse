import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w433-beh-'));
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

test('VirtualXMLHttpRequest supports arraybuffer and blob responseType plus overrideMimeType', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const raw = new Uint8Array([10, 20, 30, 40]);
		const xhrBuf = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async () =>
				new mod.VirtualResponse(raw, {
					status: 200,
					headers: { 'content-type': 'application/octet-stream' },
				}),
		});
		xhrBuf.open('GET', '/bin');
		xhrBuf.responseType = 'arraybuffer';
		const done1 = new Promise((r) => xhrBuf.addEventListener('loadend', r));
		xhrBuf.send();
		await done1;
		assert.ok(xhrBuf.response instanceof ArrayBuffer);
		assert.deepEqual(
			Array.from(new Uint8Array(xhrBuf.response)),
			[10, 20, 30, 40],
		);

		const xhrBlob = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async () =>
				new mod.VirtualResponse('hello', {
					status: 200,
					headers: { 'content-type': 'text/plain' },
				}),
		});
		xhrBlob.open('GET', '/blob');
		xhrBlob.overrideMimeType('text/csv');
		xhrBlob.responseType = 'blob';
		const done2 = new Promise((r) => xhrBlob.addEventListener('loadend', r));
		xhrBlob.send();
		await done2;
		assert.ok(xhrBlob.response instanceof mod.VirtualBlob);
		assert.equal(xhrBlob.response.type, 'text/csv');
		assert.equal(await xhrBlob.response.text(), 'hello');
	} finally {
		await cleanup();
	}
});

test('VirtualXMLHttpRequest enforces InvalidStateError guards and emits error on transport failure', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const xhr = new mod.VirtualXMLHttpRequest({
			baseURL: 'https://api.example/',
			transport: async () => {
				throw new Error('network down');
			},
		});
		assert.throws(
			() => xhr.setRequestHeader('x-a', '1'),
			(err) => err.name === 'InvalidStateError',
		);
		assert.throws(
			() => xhr.send(),
			(err) => err.name === 'InvalidStateError',
		);

		xhr.open('GET', '/fail');
		const events = [];
		const done = new Promise((resolve) => {
			xhr.addEventListener('error', () => events.push('error'));
			xhr.addEventListener('loadend', () => {
				events.push('loadend');
				resolve();
			});
		});
		xhr.send();
		await done;

		assert.equal(xhr.readyState, mod.VirtualXMLHttpRequest.DONE);
		assert.equal(xhr.status, 0);
		assert.deepEqual(events, ['error', 'loadend']);
	} finally {
		await cleanup();
	}
});
