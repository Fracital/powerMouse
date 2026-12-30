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

test('VirtualElement supports matches, closest, before, after, replaceWith, and remove', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const outer = doc.createElement('section');
	outer.className = 'card';
	const inner = doc.createElement('div');
	const btn = doc.createElement('button');
	btn.className = 'primary';
	inner.appendChild(btn);
	outer.appendChild(inner);

	assert.equal(btn.matches('button.primary'), true);
	assert.equal(btn.matches('span'), false);
	assert.equal(btn.closest('.card'), outer);
	assert.equal(btn.closest('.missing'), null);

	const lead = doc.createElement('label');
	const trail = doc.createElement('small');
	btn.before(lead);
	btn.after(trail);
	assert.deepEqual(
		Array.from(inner.children, (n) => n.localName),
		['label', 'button', 'small'],
	);

	const repl = doc.createElement('a');
	btn.replaceWith(repl);
	assert.equal(btn.parentNode, null);
	assert.deepEqual(
		Array.from(inner.children, (n) => n.localName),
		['label', 'a', 'small'],
	);

	repl.remove();
	assert.deepEqual(
		Array.from(inner.children, (n) => n.localName),
		['label', 'small'],
	);
});
