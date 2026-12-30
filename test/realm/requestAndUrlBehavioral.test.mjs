import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualBlob,
				VirtualRequest,
				VirtualURL,
				createVirtualURLClass,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts VirtualRequest and VirtualURL behavioral', () => {
	test('VirtualRequest normalizes method, blocks GET/HEAD body, clones, and enforces bodyUsed', async () => {
		const { VirtualRequest, VirtualURL } = await loadWebPlatform();

		assert.throws(
			() => new VirtualRequest('https://example.com', { body: 'x' }),
			/GET\/HEAD method cannot have body/,
		);
		assert.throws(
			() =>
				new VirtualRequest('https://example.com', {
					method: 'HEAD',
					body: 'x',
				}),
			/GET\/HEAD method cannot have body/,
		);

		const req = new VirtualRequest(new VirtualURL('https://example.com/api'), {
			method: 'post',
			body: JSON.stringify({ ok: 1 }),
			headers: { 'x-a': '1' },
		});
		assert.equal(req.method, 'POST');
		assert.equal(req.url, 'https://example.com/api');
		assert.equal(req.headers.get('x-a'), '1');

		const cloned = req.clone();
		assert.equal(await req.text(), '{"ok":1}');
		assert.equal(req.bodyUsed, true);
		assert.throws(() => req.clone(), /already used/);
		assert.deepEqual(await cloned.json(), { ok: 1 });

		const derived = new VirtualRequest(cloned, { method: 'put' });
		assert.equal(derived.method, 'PUT');
		assert.equal(derived.url, 'https://example.com/api');
	});

	test('VirtualURL syncs search and searchParams and createVirtualURLClass isolates object URLs', async () => {
		const { VirtualBlob, VirtualURL, createVirtualURLClass } =
			await loadWebPlatform();

		const u = new VirtualURL('/path?a=1#frag', 'https://example.com');
		assert.equal(u.href, 'https://example.com/path?a=1#frag');
		assert.equal(u.toJSON(), 'https://example.com/path?a=1#frag');
		u.searchParams.append('b', '2');
		assert.equal(u.search, '?a=1&b=2');
		u.search = '?c=3';
		assert.equal(u.searchParams.get('c'), '3');
		assert.equal(u.searchParams.get('a'), null);
		u.hash = '#top';
		assert.equal(u.hash, '#top');

		const sA = createVirtualURLClass('https://a.example');
		const sB = createVirtualURLClass('https://b.example');
		const blob = new VirtualBlob(['hi'], { type: 'text/plain' });
		const urlA = sA.URL.createObjectURL(blob);
		assert.equal(urlA.startsWith('blob:https://a.example/'), true);
		assert.equal(sA.URL.resolveObjectURL(urlA), blob);
		assert.equal(sB.URL.resolveObjectURL(urlA), null);
		sA.URL.revokeObjectURL(urlA);
		assert.equal(sA.URL.resolveObjectURL(urlA), null);
	});
});
