import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadModules() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-bodybytes-fieldlist-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export * from ${JSON.stringify(join(rootDir, 'src/server/bodyBytes.ts'))};
export * from ${JSON.stringify(join(rootDir, 'src/server/fieldList.ts'))};
`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('BodyBytes handles empty, single-chunk copy handOver, and multi-chunk detach recovery', async () => {
	const { BodyBytes } = await loadModules();

	// null body -> EMPTY_BODY
	const nullRes = await BodyBytes.read(new Response(null));
	assert.equal(nullRes.size, 0);
	assert.equal(nullRes.bytes.byteLength, 0);
	assert.equal(nullRes.handOver().byteLength, 0);

	// all-empty chunks -> size 0
	const empty = new BodyBytes([new Uint8Array(0), new Uint8Array(0)]);
	assert.equal(empty.size, 0);

	// single non-empty chunk: handOver slices a copy so original chunk stays usable
	const backing = new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4);
	const single = new BodyBytes([new Uint8Array(0), backing]);
	assert.equal(single.size, 3);
	const copied = single.handOver();
	assert.deepEqual([...new Uint8Array(copied)], [2, 3, 4]);
	structuredClone(copied, { transfer: [copied] });
	assert.deepEqual([...single.bytes], [2, 3, 4]);

	// multi-chunk: handOver transfers own buffer; reading .bytes rejoins from kept chunks
	const multi = new BodyBytes([
		new Uint8Array([10, 20]),
		new Uint8Array([30, 40, 50]),
	]);
	assert.equal(multi.size, 5);
	const owned = multi.handOver();
	assert.deepEqual([...new Uint8Array(owned)], [10, 20, 30, 40, 50]);
	assert.equal(owned, multi.bytes.buffer);
	structuredClone(owned, { transfer: [owned] });
	assert.equal(owned.byteLength, 0);
	assert.deepEqual([...multi.bytes], [10, 20, 30, 40, 50]);
});

test('BodyBytes.read reads multi-chunk streams and rejects non-Uint8Array chunks', async () => {
	const { BodyBytes } = await loadModules();

	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([65, 66]));
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(new Uint8Array([67]));
			controller.close();
		},
	});
	const read = await BodyBytes.read(new Response(stream));
	assert.equal(read.size, 3);
	assert.equal(new TextDecoder().decode(read.bytes), 'ABC');

	const badStream = new ReadableStream({
		start(controller) {
			controller.enqueue('not-bytes');
			controller.close();
		},
	});
	await assert.rejects(
		() => BodyBytes.read(new Response(badStream)),
		(err) => err instanceof TypeError && /not a Uint8Array/.test(err.message),
	);
});

test('fieldList returns lowercased sorted entries with combined values', async () => {
	const { fieldList } = await loadModules();

	assert.deepEqual(fieldList(new Headers()), []);

	const headers = new Headers();
	headers.append('X-B', '1');
	headers.append('X-A', 'first');
	headers.append('x-b', '2');
	assert.deepEqual(fieldList(headers), [
		['x-a', 'first'],
		['x-b', '1, 2'],
	]);
});
