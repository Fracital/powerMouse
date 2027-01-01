import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const entry = path.resolve('src/vdom/VirtualDOM.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/VirtualDOM.ts select.options caching and invalidation', () => {
	it('caches options array and invalidates when options are added or removed', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		doc.parseHTML(
			'<html><body><select id="s"><option value="a">A</option><option value="b">B</option></select></body></html>',
		);

		const sel = doc.getElementById('s');
		const first = sel.options;
		assert.equal(first, sel.options);
		assert.equal(first.length, 2);
		assert.equal(sel.selectedIndex, 0);
		assert.equal(sel.value, 'a');

		sel.value = 'b';
		assert.equal(sel.selectedIndex, 1);
		assert.equal(sel.value, 'b');

		const optC = doc.createElement('option');
		optC.setAttribute('value', 'c');
		optC.textContent = 'C';
		sel.appendChild(optC);
		assert.equal(sel.options.length, 3);
		sel.value = 'c';
		assert.equal(sel.selectedIndex, 2);
		assert.equal(sel.value, 'c');

		sel.removeChild(optC);
		assert.equal(sel.options.length, 2);
		assert.equal(sel.selectedIndex, -1);
	});
});
