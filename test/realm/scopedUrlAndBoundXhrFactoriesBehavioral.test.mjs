import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w551-beh-'));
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

test('createVirtualURLClass isolates object URL registries across realms', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const a = mod.createVirtualURLClass('https://a.example');
		const b = mod.createVirtualURLClass('https://b.example');
		const blob = new mod.VirtualBlob(['secret'], { type: 'text/plain' });

		const urlA = a.URL.createObjectURL(blob);
		assert.ok(urlA.startsWith('blob:https://a.example/'));
		assert.equal(a.URL.resolveObjectURL(urlA), blob);
		assert.equal(b.URL.resolveObjectURL(urlA), null);
		assert.equal(mod.VirtualURL.resolveObjectURL(urlA), null);

		b.URL.revokeObjectURL(urlA);
		assert.equal(a.URL.resolveObjectURL(urlA), blob);
		assert.equal(a.registry.size, 1);
		assert.equal(b.registry.size, 0);

		a.URL.revokeObjectURL(urlA);
		assert.equal(a.URL.resolveObjectURL(urlA), null);
		assert.equal(a.registry.size, 0);
	} finally {
		await cleanup();
	}
});

test('createVirtualXMLHttpRequestClass applies default transport/baseURL and allows overrides', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const calls = [];
		const defaultTransport = async (req) => {
			calls.push(['default', req.url]);
			return new Response('from-default', { status: 200 });
		};
		const overrideTransport = async (req) => {
			calls.push(['override', req.url]);
			return new Response('from-override', { status: 200 });
		};

		const BoundXHR = mod.createVirtualXMLHttpRequestClass({
			transport: defaultTransport,
			baseURL: 'https://base.example/api/',
		});

		const x1 = new BoundXHR(null);
		x1.open('GET', 'items');
		await new Promise((resolve, reject) => {
			x1.onload = () => resolve();
			x1.onerror = () => reject(new Error('xhr1 failed'));
			x1.send();
		});
		assert.equal(x1.responseText, 'from-default');
		assert.deepEqual(calls[0], ['default', 'https://base.example/api/items']);

		const x2 = new BoundXHR({
			transport: overrideTransport,
			baseURL: 'https://other.example/',
		});
		x2.open('GET', 'ping');
		await new Promise((resolve, reject) => {
			x2.onload = () => resolve();
			x2.onerror = () => reject(new Error('xhr2 failed'));
			x2.send();
		});
		assert.equal(x2.responseText, 'from-override');
		assert.deepEqual(calls[1], ['override', 'https://other.example/ping']);
	} finally {
		await cleanup();
	}
});
