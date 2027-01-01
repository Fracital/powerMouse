import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('setAttribute converts non-string qualifiedName as DOMString', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');

	div.setAttribute(null, 'n');
	assert.equal(div.getAttribute('null'), 'n');

	div.setAttribute(undefined, 'u');
	assert.equal(div.getAttribute('undefined'), 'u');

	div.setAttribute({ toString: () => 'data-k' }, 'v');
	assert.equal(div.getAttribute('data-k'), 'v');

	assert.throws(
		() => div.setAttribute({ toString: () => 'bad name' }, 'x'),
		(err) => err.name === 'InvalidCharacterError',
	);
});
