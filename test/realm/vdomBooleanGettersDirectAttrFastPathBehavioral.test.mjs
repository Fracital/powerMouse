import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualElement boolean and popover getters reflect attributes directly with null/present parity', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://app.example/');

	const input = doc.createElement('input');
	assert.equal(input.disabled, false);
	assert.equal(input.hidden, false);
	assert.equal(input.readOnly, false);
	assert.equal(input.checked, false);
	assert.equal(input.popover, null);

	input.setAttribute('DISABLED', '');
	input.setAttribute('HIDDEN', '');
	input.setAttribute('READONLY', '');
	input.setAttribute('CHECKED', '');
	input.setAttribute('POPOVER', 'auto');
	assert.equal(input.disabled, true);
	assert.equal(input.hidden, true);
	assert.equal(input.readOnly, true);
	assert.equal(input.checked, true);
	assert.equal(input.popover, 'auto');

	const opt = doc.createElement('option');
	assert.equal(opt.selected, false);
	opt.setAttribute('selected', '');
	assert.equal(opt.selected, true);

	const sel = doc.createElement('select');
	assert.equal(sel.type, 'select-one');
	sel.setAttribute('multiple', '');
	assert.equal(sel.type, 'select-multiple');

	const anchor = doc.createElement('a');
	assert.equal(anchor.href, '');
	anchor.setAttribute('href', 'https://example.org/p');
	assert.equal(anchor.href, 'https://example.org/p');
});
