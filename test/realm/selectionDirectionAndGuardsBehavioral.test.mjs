import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadBundle() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w419-beh-'));
	const out = path.join(dir, 'bundle.mjs');
	await build({
		stdin: {
			contents: `
				export { VirtualSelection } from './src/realm/mdnWave3Platform.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualRange } from './src/vdom/mdnDomCore.ts';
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

test('VirtualSelection tracks forward/backward direction, Caret/Range/None types, and guards', async () => {
	const { mod, cleanup } = await loadBundle();
	try {
		const doc = new mod.VirtualDocument();
		const div = doc.createElement('div');
		const text = doc.createTextNode('abcdef');
		div.appendChild(text);
		doc.appendChild(div);

		const sel = new mod.VirtualSelection(doc);
		assert.equal(sel.rangeCount, 0);
		assert.equal(sel.type, 'None');
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.direction, 'none');
		assert.equal(sel.anchorNode, null);
		assert.equal(sel.focusNode, null);

		assert.throws(
			() => sel.getRangeAt(0),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(() => sel.addRange({}), TypeError);

		const r = new mod.VirtualRange();
		r.setStart(text, 1);
		r.setEnd(text, 4);
		sel.addRange(r);
		assert.equal(sel.type, 'Range');
		assert.equal(sel.isCollapsed, false);
		assert.equal(sel.direction, 'forward');
		assert.equal(sel.anchorOffset, 1);
		assert.equal(sel.focusOffset, 4);
		assert.equal(sel.toString(), 'bcd');

		const other = new mod.VirtualRange();
		assert.throws(
			() => sel.removeRange(other),
			(err) => err.name === 'NotFoundError',
		);

		sel.setBaseAndExtent(text, 5, text, 2);
		assert.equal(sel.direction, 'backward');
		assert.equal(sel.anchorOffset, 5);
		assert.equal(sel.focusOffset, 2);
		assert.equal(sel.toString(), 'cde');

		sel.collapse(text, 3);
		assert.equal(sel.type, 'Caret');
		assert.equal(sel.isCollapsed, true);
		assert.equal(sel.anchorOffset, 3);

		sel.collapse(null);
		assert.equal(sel.rangeCount, 0);
		assert.equal(sel.type, 'None');
	} finally {
		await cleanup();
	}
});
