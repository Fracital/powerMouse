import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w538-beh-'));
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

test('VirtualRequest normalizes HTTP methods and extracts body types with defensive copies', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() =>
				new mod.VirtualRequest('https://app.example/', {
					method: 'BAD METHOD',
				}),
			TypeError,
		);
		assert.throws(
			() => new mod.VirtualRequest('https://app.example/', { method: '' }),
			TypeError,
		);

		// Standard methods uppercase; custom token methods keep original casing.
		assert.equal(
			new mod.VirtualRequest('https://app.example/', { method: 'delete' })
				.method,
			'DELETE',
		);
		assert.equal(
			new mod.VirtualRequest('https://app.example/', { method: 'patch' })
				.method,
			'patch',
		);

		// URLSearchParams body sets form-urlencoded content-type.
		const sp = new mod.VirtualURLSearchParams({ k: 'v 1' });
		const reqSp = new mod.VirtualRequest('https://app.example/', {
			method: 'post',
			body: sp,
		});
		assert.equal(
			reqSp.headers.get('content-type'),
			'application/x-www-form-urlencoded;charset=UTF-8',
		);
		assert.equal(await reqSp.text(), 'k=v+1');

		// TypedArray body is copied defensively and leaves content-type unset.
		const buf = new Uint8Array([1, 2, 3]);
		const reqBuf = new mod.VirtualRequest('https://app.example/', {
			method: 'put',
			body: buf,
		});
		buf[0] = 99;
		assert.equal(reqBuf.headers.get('content-type'), null);
		assert.deepEqual(Array.from(await reqBuf.bytes()), [1, 2, 3]);
		assert.equal(reqBuf.bodyUsed, true);
		await assert.rejects(() => reqBuf.arrayBuffer(), TypeError);

		// Blob body inherits blob type.
		const blob = new mod.VirtualBlob(['{"a":1}'], { type: 'application/json' });
		const reqBlob = new mod.VirtualRequest('https://app.example/', {
			method: 'post',
			body: blob,
		});
		assert.equal(reqBlob.headers.get('content-type'), 'application/json');
		assert.deepEqual(await reqBlob.json(), { a: 1 });
	} finally {
		await cleanup();
	}
});

test('VirtualResponse null body stays unused and non-null body stream is cached', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const empty = new mod.VirtualResponse(null, { status: 204 });
		assert.equal(empty.body, null);
		assert.equal(await empty.text(), '');
		assert.equal((await empty.arrayBuffer()).byteLength, 0);
		assert.equal(empty.bodyUsed, false);

		const res = new mod.VirtualResponse('stream-data');
		const s1 = res.body;
		const s2 = res.body;
		assert.ok(s1);
		assert.equal(s1, s2);
		const { value } = await s1.getReader().read();
		assert.equal(new TextDecoder().decode(value), 'stream-data');
	} finally {
		await cleanup();
	}
});
