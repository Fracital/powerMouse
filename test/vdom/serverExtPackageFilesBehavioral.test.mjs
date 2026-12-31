import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStore() {
	const outDir = join(
		tmpdir(),
		`stomp-ext-pkg-files-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'store.mjs');
	await esbuild.build({
		entryPoints: ['src/server/extensions/store.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function installFakeCaches() {
	const prev = globalThis.caches;
	const buckets = new Map();
	const deleted = [];
	const ensure = (name) => {
		if (!buckets.has(name)) buckets.set(name, new Map());
		return buckets.get(name);
	};
	globalThis.caches = {
		open: async (name) => {
			const store = ensure(name);
			return {
				match: async (url) => store.get(url)?.clone(),
				put: async (url, res) => {
					store.set(url, res);
				},
			};
		},
		delete: async (name) => {
			deleted.push(name);
			return buckets.delete(name);
		},
	};
	return {
		deleted,
		restore: () => {
			if (prev === undefined) delete globalThis.caches;
			else globalThis.caches = prev;
		},
	};
}

async function deflateRaw(bytes) {
	const stream = new Blob([bytes])
		.stream()
		.pipeThrough(new CompressionStream('deflate-raw'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

test('server extensions store: PackageFiles write/bytes/read/text/inflate/remove and proto safety', async () => {
	const fake = installFakeCaches();
	const { mod, cleanup } = await loadStore();
	try {
		const id = 'a'.repeat(32);
		const enc = new TextEncoder();
		const plainBytes = enc.encode('console.log("stored");');
		const rawForDeflate = enc.encode('body { color: green; }');
		const deflated = await deflateRaw(rawForDeflate);

		const packBytes = new Uint8Array(plainBytes.length + deflated.length);
		packBytes.set(plainBytes, 0);
		packBytes.set(deflated, plainBytes.length);

		await mod.files.write(id, new Blob([packBytes]), {
			'bg.js': [0, plainBytes.length, plainBytes.length, 0],
			'style.css': [
				plainBytes.length,
				deflated.length,
				rawForDeflate.length,
				8,
			],
		});

		assert.equal(await mod.files.text(id, 'bg.js'), 'console.log("stored");');
		assert.equal(
			await mod.files.text(id, 'style.css'),
			'body { color: green; }',
		);

		const res = await mod.files.read(id, 'style.css');
		assert.ok(res);
		assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8');
		assert.equal(
			res.headers.get('content-length'),
			String(rawForDeflate.byteLength),
		);
		assert.equal(await res.text(), 'body { color: green; }');

		// Missing and prototype keys safely return null
		assert.equal(await mod.files.bytes(id, 'missing.js'), null);
		assert.equal(await mod.files.bytes(id, 'toString'), null);
		assert.equal(await mod.files.bytes(id, '__proto__'), null);
		assert.equal(await mod.files.read(id, 'missing.js'), null);
		assert.equal(await mod.files.text(id, 'missing.js'), null);

		// mimeOf edge cases
		assert.equal(mod.mimeOf('dir/file.JS'), 'text/javascript; charset=utf-8');
		assert.equal(mod.mimeOf('dir.v1/noext'), 'application/octet-stream');
		assert.equal(mod.mimeOf('dir/trailing.'), 'application/octet-stream');
		assert.equal(mod.mimeOf('dir/unknown.xyz'), 'application/octet-stream');

		// remove() clears in-memory state and deletes all three caches
		await mod.files.remove(id);
		assert.equal(fake.deleted.length, 3);
		assert.equal(await mod.files.bytes(id, 'bg.js'), null);
	} finally {
		cleanup();
		fake.restore();
	}
});
