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

test('innerHTML implicitly closes rp and rt elements inside ruby per HTML 13.2.6.4.7', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const d = doc.createElement('div');

	d.innerHTML = '<ruby>漢<rp>(<rt>kan<rp>)</ruby>';
	const ruby = d.querySelector('ruby');
	assert.deepEqual(
		ruby.children.map((c) => c.localName),
		['rp', 'rt', 'rp'],
	);
	assert.deepEqual(
		ruby.children.map((c) => c.textContent),
		['(', 'kan', ')'],
	);

	d.innerHTML = '<ruby>A<rt>a<rt>b</ruby>';
	const ruby2 = d.querySelector('ruby');
	assert.deepEqual(
		ruby2.children.map((c) => c.localName),
		['rt', 'rt'],
	);
	assert.deepEqual(
		ruby2.children.map((c) => c.textContent),
		['a', 'b'],
	);
});
