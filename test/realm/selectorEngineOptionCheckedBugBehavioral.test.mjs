import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';`,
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

test('SelectorEngine: :checked matches selected <option> and checked checkbox/radio <input> only', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		`<!doctype html><html><body>
			<select id="s">
				<option id="o1">one</option>
				<option id="o2" selected>two</option>
			</select>
			<input id="cb1" type="checkbox">
			<input id="cb2" type="checkbox" checked>
			<input id="r1" type="radio" name="g" checked>
			<input id="txt" type="text" checked>
			<div id="d" checked></div>
		</body></html>`,
		'https://app.example/',
	);

	const o1 = doc.getElementById('o1');
	const o2 = doc.getElementById('o2');
	assert.equal(o1.matches(':checked'), false);
	assert.equal(o2.matches(':checked'), true);

	// live .selected mutation overrides initial attribute
	o2.selected = false;
	o1.selected = true;
	assert.equal(o1.matches(':checked'), true);
	assert.equal(o2.matches(':checked'), false);

	assert.equal(doc.getElementById('cb1').matches(':checked'), false);
	assert.equal(doc.getElementById('cb2').matches(':checked'), true);
	assert.equal(doc.getElementById('r1').matches(':checked'), true);
	assert.equal(doc.getElementById('txt').matches(':checked'), false);
	assert.equal(doc.getElementById('d').matches(':checked'), false);
});
