import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w375-beh-'));
	const out = path.join(dir, 'combined.mjs');
	await build({
		stdin: {
			contents: `
				export * from './src/vdom/VirtualDOM.ts';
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

test('VirtualSelection collapse, extend, toString, and removeAllRanges', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const div = doc.createElement('div');
		const txt = doc.createTextNode('hello world');
		div.appendChild(txt);
		doc.appendChild(div);

		const sel = new mod.VirtualSelection(doc);
		assert.equal(sel.rangeCount, 0);
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.toString(), '');

		sel.collapse(txt, 0);
		assert.equal(sel.rangeCount, 1);
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorNode, txt);
		assert.equal(sel.anchorOffset, 0);

		sel.extend(txt, 5);
		assert.equal(sel.isCollapsed, false);
		assert.equal(sel.focusNode, txt);
		assert.equal(sel.focusOffset, 5);
		assert.equal(sel.toString(), 'hello');

		sel.collapseToEnd();
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorOffset, 5);

		sel.removeAllRanges();
		assert.equal(sel.rangeCount, 0);
		assert.equal(sel.anchorNode, null);
		assert.equal(sel.focusNode, null);
	} finally {
		await cleanup();
	}
});
