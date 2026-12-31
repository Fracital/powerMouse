import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w580-beh-'));
	const out = path.join(dir, 'wave3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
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

test('VirtualFileList supports live source, proxy traps, item guards, and iteration', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const f1 = { name: 'a.txt' };
		const f2 = { name: 'b.txt' };
		const backing = [f1];
		const live = new mod.VirtualFileList(() => backing);

		assert.equal(live.length, 1);
		assert.equal(live[0], f1);
		assert.equal(0 in live, true);
		assert.equal(1 in live, false);
		assert.deepEqual(Object.keys(live), ['0']);
		const desc = Object.getOwnPropertyDescriptor(live, '0');
		assert.equal(desc.value, f1);
		assert.equal(desc.writable, false);
		assert.equal(desc.enumerable, true);

		backing.push(f2);
		assert.equal(live.length, 2);
		assert.equal(live.item(1), f2);
		assert.equal(live.item(-1), null);
		assert.equal(live.item(NaN), null);
		assert.equal(live.item(Infinity), null);
		assert.equal(live.item(9), null);
		assert.deepEqual([...live], [f1, f2]);

		// snapshot array ignores later external mutation
		const snapInput = [f1];
		const snap = new mod.VirtualFileList(snapInput);
		snapInput.push(f2);
		assert.equal(snap.length, 1);
		assert.equal(snap.item(0), f1);
	} finally {
		await cleanup();
	}
});

test('VirtualDataTransferItem handles string/file kinds, microtask getAsString, and null handles', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const strItem = new mod.VirtualDataTransferItem(
			'string',
			'text/plain',
			'hello',
			null,
		);
		assert.equal(strItem.kind, 'string');
		assert.equal(strItem.type, 'text/plain');
		assert.equal(strItem._getStringSync(), 'hello');
		assert.equal(strItem.getAsFile(), null);
		assert.equal(strItem.webkitGetAsEntry(), null);
		assert.equal(await strItem.getAsFileSystemHandle(), null);

		strItem._setStringSync('updated');
		const received = await new Promise((resolve) => {
			strItem.getAsString(resolve);
		});
		assert.equal(received, 'updated');
		strItem.getAsString(null);

		const fileObj = { name: 'doc.pdf' };
		const fileItem = new mod.VirtualDataTransferItem(
			'file',
			'application/pdf',
			null,
			fileObj,
		);
		assert.equal(fileItem.getAsFile(), fileObj);
		let called = false;
		fileItem.getAsString(() => {
			called = true;
		});
		await Promise.resolve();
		assert.equal(called, false);
	} finally {
		await cleanup();
	}
});
