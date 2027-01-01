import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-select-size-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
					export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('single select with size > 1 does not implicitly select the first option', async () => {
	const { mod, dir } = await loadModules();
	try {
		const doc = new mod.VirtualDocument();
		const makeSelect = (sizeAttr) => {
			const sel = mod.createHtmlElementForTag(doc, 'select');
			if (sizeAttr !== null) sel.setAttribute('size', sizeAttr);
			const o1 = mod.createHtmlElementForTag(doc, 'option');
			o1.setAttribute('value', 'a');
			o1.textContent = 'A';
			const o2 = mod.createHtmlElementForTag(doc, 'option');
			o2.setAttribute('value', 'b');
			o2.textContent = 'B';
			sel.appendChild(o1);
			sel.appendChild(o2);
			return { sel, o1, o2 };
		};

		const size4 = makeSelect('4');
		assert.equal(size4.sel.selectedIndex, -1);
		assert.equal(size4.sel.value, '');
		assert.equal(size4.sel.selectedOptions.length, 0);
		assert.equal(size4.o1.selected, false);
		assert.equal(size4.o2.selected, false);
		assert.equal(size4.sel.querySelectorAll('option:checked').length, 0);

		size4.o2.setAttribute('selected', '');
		assert.equal(size4.sel.selectedIndex, 1);
		assert.equal(size4.sel.value, 'b');
		assert.equal(size4.o2.selected, true);

		const size1 = makeSelect('1');
		assert.equal(size1.sel.selectedIndex, 0);
		assert.equal(size1.sel.value, 'a');
		assert.equal(size1.o1.selected, true);

		const defaultSize = makeSelect(null);
		assert.equal(defaultSize.sel.selectedIndex, 0);
		assert.equal(defaultSize.sel.value, 'a');
		assert.equal(defaultSize.o1.selected, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
