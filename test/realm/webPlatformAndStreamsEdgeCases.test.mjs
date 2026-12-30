import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-wp-streams-edge-'));
	const wpOut = path.join(dir, 'wp.mjs');
	const scOut = path.join(dir, 'sc.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
	]);
	const [wp, sc] = await Promise.all([
		import(pathToFileURL(wpOut).href),
		import(pathToFileURL(scOut).href),
	]);
	return {
		wp,
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualHeaders edge cases: validation, case folding, set-cookie', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		const h = new wp.VirtualHeaders();
		assert.throws(() => h.set('bad name', '1'), TypeError);
		assert.throws(() => h.set('x-bad', 'a\nb'), TypeError);
		assert.throws(() => h.set('x-wide', '\u0100'), TypeError);
		h.append('X-Test', 'one');
		h.append('x-test', 'two');
		assert.equal(h.get('X-TEST'), 'one, two');
		h.append('Set-Cookie', 'a=1');
		h.append('set-cookie', 'b=2');
		assert.deepEqual(h.getSetCookie(), ['a=1', 'b=2']);
		h.delete('x-test');
		assert.equal(h.has('x-test'), false);
	} finally {
		await cleanup();
	}
});

test('VirtualURLSearchParams and VirtualFormData edge cases', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		const p = new wp.VirtualURLSearchParams(
			'a=hello+world&b=%zz&c=&__proto__=x',
		);
		assert.equal(p.get('a'), 'hello world');
		assert.equal(p.get('b'), '%zz');
		assert.equal(p.get('c'), '');
		assert.equal(p.get('__proto__'), 'x');
		p.append('a', '2');
		assert.deepEqual(p.getAll('a'), ['hello world', '2']);
		p.set('a', 'only');
		assert.equal(p.toString(), 'a=only&b=%25zz&c=&__proto__=x');

		const fd = new wp.VirtualFormData();
		fd.append('__proto__', 'safe');
		fd.append('__proto__', 'two');
		assert.equal(fd.get('__proto__'), 'safe');
		assert.deepEqual(fd.getAll('__proto__'), ['safe', 'two']);
		fd.set('__proto__', 'replaced');
		assert.deepEqual(fd.getAll('__proto__'), ['replaced']);
		fd.delete('__proto__');
		assert.equal(fd.has('__proto__'), false);
	} finally {
		await cleanup();
	}
});

test('VirtualTextDecoder streaming UTF-8 and BOM handling', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		const dec = new wp.VirtualTextDecoder('utf-8');
		// Split Euro sign (E2 82 AC) across three chunks
		assert.equal(dec.decode(new Uint8Array([0xe2]), { stream: true }), '');
		assert.equal(dec.decode(new Uint8Array([0x82]), { stream: true }), '');
		assert.equal(dec.decode(new Uint8Array([0xac])), '\u20ac');

		// BOM stripped by default, preserved with ignoreBOM: true
		const withBom = new Uint8Array([0xef, 0xbb, 0xbf, 0x41]);
		assert.equal(new wp.VirtualTextDecoder('utf-8').decode(withBom), 'A');
		assert.equal(
			new wp.VirtualTextDecoder('utf-8', { ignoreBOM: true }).decode(withBom),
			'\ufeffA',
		);

		// Invalid encoding label throws RangeError
		assert.throws(() => new wp.VirtualTextDecoder('no-such-enc'), RangeError);
	} finally {
		await cleanup();
	}
});

test('VirtualBlob.slice and VirtualFile.lastModified numeric edge cases', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		const blob = new wp.VirtualBlob(['abcdef'], { type: 'text/plain' });
		assert.equal(await blob.slice(NaN, Infinity).text(), 'abcdef');
		assert.equal(await blob.slice(-2, 6).text(), 'ef');
		assert.equal(await blob.slice(4, 2).text(), '');
		assert.equal(await blob.slice(-Infinity, 2).text(), 'ab');

		const fNaN = new wp.VirtualFile(['x'], 'a.txt', { lastModified: NaN });
		assert.equal(fNaN.lastModified, 0);
		const fInf = new wp.VirtualFile(['x'], 'b.txt', { lastModified: Infinity });
		assert.equal(fInf.lastModified, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualReadableStream.tee delivers remaining branch when first cancels', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const stream = new sc.VirtualReadableStream({
			start(c) {
				c.enqueue(1);
				c.enqueue(2);
				c.enqueue(3);
				c.close();
			},
		});
		const [b1, b2] = stream.tee();
		const r1 = b1.getReader();
		const r2 = b2.getReader();
		assert.deepEqual(await r1.read(), { value: 1, done: false });
		await r1.cancel('stop');
		const got2 = [];
		for (;;) {
			const res = await r2.read();
			if (res.done) break;
			got2.push(res.value);
		}
		assert.deepEqual(got2, [1, 2, 3]);
	} finally {
		await cleanup();
	}
});

test('VirtualBroadcastChannel origin isolation and closed-state throws', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const hub = new sc.VirtualBroadcastChannelHub();
		const a1 = new sc.VirtualBroadcastChannel('sync', {
			origin: 'https://a.example',
			hub,
		});
		const a2 = new sc.VirtualBroadcastChannel('sync', {
			origin: 'https://a.example',
			hub,
		});
		const b1 = new sc.VirtualBroadcastChannel('sync', {
			origin: 'https://b.example',
			hub,
		});
		const gotA = [];
		const gotB = [];
		a2.onmessage = (e) => gotA.push(e.data);
		b1.onmessage = (e) => gotB.push(e.data);
		a1.postMessage({ ok: true });
		await new Promise((r) => setTimeout(r, 15));
		assert.deepEqual(gotA, [{ ok: true }]);
		assert.deepEqual(gotB, []);

		a1.close();
		assert.throws(
			() => a1.postMessage('nope'),
			(err) => err && err.name === 'InvalidStateError',
		);
		a2.close();
		b1.close();
	} finally {
		await cleanup();
	}
});
