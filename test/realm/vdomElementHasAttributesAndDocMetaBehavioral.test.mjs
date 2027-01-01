import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('Element.hasAttributes() tracks attribute and dirty style state', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	assert.equal(el.hasAttributes(), false);
	el.setAttribute('data-x', '1');
	assert.equal(el.hasAttributes(), true);
	el.removeAttribute('data-x');
	assert.equal(el.hasAttributes(), false);

	el.style.color = 'red';
	assert.equal(el.hasAttributes(), true);
});

test('Document exposes characterSet and compatMode', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();

	assert.equal(doc.characterSet, 'UTF-8');
	assert.equal(doc.compatMode, 'CSS1Compat');
});
