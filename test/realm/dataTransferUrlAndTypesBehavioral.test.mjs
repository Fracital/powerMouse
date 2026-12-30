import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w400-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: `
				export { VirtualDataTransfer } from './src/realm/mdnWave3Platform.ts';
				export { VirtualFile } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

test('VirtualDataTransfer normalizes text/url formats, skips comments, and freezes types', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const dt = new mod.VirtualDataTransfer();
		assert.equal(dt.dropEffect, 'none');
		dt.dropEffect = 'invalid-effect';
		assert.equal(dt.dropEffect, 'none');
		dt.dropEffect = 'copy';
		assert.equal(dt.dropEffect, 'copy');

		assert.equal(dt.effectAllowed, 'uninitialized');
		dt.effectAllowed = 'bogus';
		assert.equal(dt.effectAllowed, 'uninitialized');
		dt.effectAllowed = 'copyMove';
		assert.equal(dt.effectAllowed, 'copyMove');

		dt.setData('Text', 'first');
		dt.setData('text/plain', 'updated');
		assert.equal(dt.getData('text'), 'updated');
		assert.equal(dt.getData('text/plain'), 'updated');
		assert.deepEqual(dt.types, ['text/plain']);
		assert.equal(Object.isFrozen(dt.types), true);

		const uriList =
			'# comment\r\n   \r\n  https://example.com/a  \r\nhttps://example.com/b';
		dt.setData('text/uri-list', uriList);
		assert.equal(dt.getData('url'), 'https://example.com/a');
		assert.equal(dt.getData('text/uri-list'), uriList);

		dt.setData('url', '# only comment\n   \n');
		assert.equal(dt.getData('url'), '');

		assert.throws(
			() => dt.items.add('dup', 'text/plain'),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualDataTransfer clearData preserves Files items and reflects live FileList', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const dt = new mod.VirtualDataTransfer();
		dt.setData('text/plain', 'hello');
		dt.setData('text/html', '<b>hi</b>');

		const f1 = new mod.VirtualFile(['abc'], 'a.txt', { type: 'text/plain' });
		const f2 = new mod.VirtualFile(['de'], 'b.bin', {
			type: 'application/octet-stream',
		});
		dt.items.add(f1);
		dt.items.add(f2);

		assert.deepEqual(dt.types, ['text/plain', 'text/html', 'Files']);
		assert.equal(dt.files.length, 2);
		assert.equal(dt.files.item(0), f1);
		assert.equal(dt.files.item(1), f2);
		assert.equal(dt.files.item(2), null);

		dt.clearData('text');
		assert.equal(dt.getData('text/plain'), '');
		assert.equal(dt.getData('text/html'), '<b>hi</b>');
		assert.equal(dt.files.length, 2);

		dt.clearData();
		assert.equal(dt.getData('text/html'), '');
		assert.deepEqual(dt.types, ['Files']);
		assert.equal(dt.files.length, 2);
	} finally {
		await cleanup();
	}
});
