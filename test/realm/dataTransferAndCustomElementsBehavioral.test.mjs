import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w371-beh-'));
	const out = path.join(dir, 'combined.mjs');
	await build({
		stdin: {
			contents: `
				export * from './src/realm/mdnWebPlatform.ts';
				export * from './src/realm/mdnWave3Platform.ts';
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

test('VirtualDataTransfer setData/getData/clearData, format normalization, and files', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const dt = new mod.VirtualDataTransfer();
		dt.setData('text', 'hello');
		assert.equal(dt.getData('text/plain'), 'hello');
		assert.equal(dt.getData('TEXT'), 'hello');
		assert.deepEqual(Array.from(dt.types), ['text/plain']);

		dt.setData('url', 'https://a.example\r\n#comment');
		assert.equal(dt.getData('text/uri-list'), 'https://a.example\r\n#comment');

		const f = new mod.VirtualFile(['abc'], 'a.txt', { type: 'text/plain' });
		dt.items.add(f);
		assert.equal(dt.files.length, 1);
		assert.equal(dt.files.item(0).name, 'a.txt');

		dt.clearData('text');
		assert.equal(dt.getData('text/plain'), '');
		dt.clearData();
		assert.equal(dt.getData('text/uri-list'), '');
	} finally {
		await cleanup();
	}
});

test('VirtualCustomElementRegistry define, get, getName, whenDefined, and guards', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const reg = new mod.VirtualCustomElementRegistry();

		class Bad {}
		assert.throws(
			() => reg.define('nohyphen', Bad),
			(err) => err.name === 'SyntaxError',
		);

		class MyWidget {}
		const pending = reg.whenDefined('my-widget');
		reg.define('my-widget', MyWidget);
		assert.equal(await pending, MyWidget);
		assert.equal(reg.get('my-widget'), MyWidget);
		assert.equal(reg.getName(MyWidget), 'my-widget');
		assert.equal(reg.get('missing-el'), undefined);

		assert.throws(
			() => reg.define('my-widget', class Other {}),
			(err) => err.name === 'NotSupportedError',
		);
		assert.throws(
			() => reg.define('other-widget', MyWidget),
			(err) => err.name === 'NotSupportedError',
		);
	} finally {
		await cleanup();
	}
});
