import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w553-beh-'));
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

test('VirtualXMLHttpRequest sets Basic auth, filters set-cookie headers, and guards state transitions', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let seenAuth = null;
		const xhr = new mod.VirtualXMLHttpRequest({
			transport: async (req) => {
				seenAuth = req.headers.get('authorization');
				const headers = new Headers();
				headers.append('set-cookie', 'a=1');
				headers.append('set-cookie2', 'b=2');
				headers.append('x-visible', 'yes');
				return new Response('ok', { status: 200, headers });
			},
		});

		assert.throws(
			() => xhr.setRequestHeader('x-a', '1'),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);
		assert.equal(xhr.getResponseHeader('x-visible'), null);
		assert.equal(xhr.getAllResponseHeaders(), '');

		xhr.open('GET', 'https://app.example/auth', true, 'alice', 'secret');
		xhr.setRequestHeader('x-custom', 'one');
		xhr.setRequestHeader('x-custom', 'two');

		await new Promise((resolve, reject) => {
			xhr.onloadend = () => resolve();
			xhr.onerror = () => reject(new Error('xhr error'));
			xhr.send();
		});

		assert.equal(seenAuth, `Basic ${btoa('alice:secret')}`);
		assert.equal(xhr.getResponseHeader('set-cookie'), null);
		assert.equal(xhr.getResponseHeader('Set-Cookie2'), null);
		assert.equal(xhr.getResponseHeader('bad header'), null);
		assert.equal(xhr.getResponseHeader('x-visible'), 'yes');

		const all = xhr.getAllResponseHeaders();
		assert.ok(all.includes('x-visible: yes'));
		assert.ok(!all.toLowerCase().includes('set-cookie'));

		assert.throws(
			() => xhr.overrideMimeType('text/plain'),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);
		assert.throws(
			() => xhr.setRequestHeader('x-late', '1'),
			(err) =>
				err instanceof mod.VirtualDOMException &&
				err.name === 'InvalidStateError',
		);
		assert.equal(xhr.responseXML, null);
	} finally {
		await cleanup();
	}
});
