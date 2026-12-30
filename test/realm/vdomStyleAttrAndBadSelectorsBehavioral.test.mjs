import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualDOM style cssText parses quoted semicolons, !important, and malformed entries', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.style.cssText =
		'color: red !important; content: "a;b"; --x: 10px; badentry';
	assert.equal(el.style.getPropertyValue('color'), 'red');
	assert.equal(el.style.getPropertyPriority('color'), 'important');
	assert.equal(el.style.getPropertyValue('content'), '"a;b"');
	assert.equal(el.style.getPropertyValue('--x'), '10px');

	el.style.cssText = '';
	assert.equal(el.style.getPropertyValue('color'), '');
});

test('VirtualDOM handles attribute case folding and malformed selectors safely', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	el.setAttribute('data-Foo', 'bar');
	assert.equal(el.getAttribute('data-foo'), 'bar');
	assert.equal(el.hasAttribute('DATA-FOO'), true);
	el.removeAttribute('DATA-FOO');
	assert.equal(el.getAttribute('data-foo'), null);

	doc.appendChild(el);
	for (const bad of ['', '[[[', 'div >', ':not(']) {
		assert.doesNotThrow(() => {
			try {
				el.querySelector(bad);
			} catch (err) {
				assert.equal(err.name, 'SyntaxError');
			}
		});
	}
});
