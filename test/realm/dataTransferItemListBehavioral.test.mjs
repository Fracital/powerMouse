import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMods() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w455-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: [
				"export * as w3 from './src/realm/mdnWave3Platform.ts';",
				"export * as wp from './src/realm/mdnWebPlatform.ts';",
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const { w3, wp } = await import(pathToFileURL(out).href);
	return {
		w3,
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualDataTransferItemList manages string/file items, proxy indexing, guards, and removal', async () => {
	const { w3, wp, cleanup } = await loadMods();
	try {
		const list = new w3.VirtualDataTransferItemList();
		assert.equal(list.length, 0);
		assert.deepEqual(Object.keys(list), []);

		assert.throws(() => list.add('missing-type'), TypeError);

		const textItem = list.add('hello', 'Text/Plain');
		assert.equal(textItem.kind, 'string');
		assert.equal(textItem.type, 'text/plain');
		assert.equal(textItem.getAsFile(), null);
		assert.equal(textItem.webkitGetAsEntry(), null);
		assert.equal(await textItem.getAsFileSystemHandle(), null);

		let seen = '';
		let calledSync = false;
		textItem.getAsString((data) => {
			seen = data;
		});
		if (seen !== '') calledSync = true;
		assert.equal(calledSync, false);
		await Promise.resolve();
		assert.equal(seen, 'hello');

		assert.throws(
			() => list.add('dup', 'text/plain'),
			(err) => err && err.name === 'NotSupportedError',
		);

		const f1 = new wp.VirtualFile(['a'], 'a.txt', { type: 'text/plain' });
		const f2 = new wp.VirtualFile(['b'], 'b.txt', { type: 'text/plain' });
		const fileItem1 = list.add(f1);
		const fileItem2 = list.add(f2);
		assert.equal(fileItem1.kind, 'file');
		assert.equal(fileItem1.getAsFile(), f1);
		assert.equal(fileItem2.getAsFile(), f2);

		let fileCbCalled = false;
		fileItem1.getAsString(() => {
			fileCbCalled = true;
		});
		await Promise.resolve();
		assert.equal(fileCbCalled, false);

		assert.equal(list.length, 3);
		assert.equal(0 in list, true);
		assert.equal(3 in list, false);
		assert.equal(list[0], textItem);
		assert.deepEqual(Object.keys(list), ['0', '1', '2']);
		assert.equal([...list].length, 3);

		list.remove(-1);
		list.remove(99);
		list.remove(NaN);
		assert.equal(list.length, 3);

		list.remove(1);
		assert.equal(list.length, 2);
		assert.equal(list[1], fileItem2);

		list.clear();
		assert.equal(list.length, 0);
		assert.equal(list[0], undefined);
	} finally {
		await cleanup();
	}
});
