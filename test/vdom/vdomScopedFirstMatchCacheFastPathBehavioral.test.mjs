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

test('direct document-element scoped queries exclude root itself and match nested descendants', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	main.setAttribute('class', 'card');
	doc.appendChild(main);

	const a = doc.createElement('main');
	a.setAttribute('class', 'card');
	const b = doc.createElement('span');
	b.setAttribute('class', 'card');
	main.appendChild(a);
	a.appendChild(b);

	// Root itself (main) must be excluded from both querySelector and getElementsBy*.
	assert.equal(main.querySelector('main'), a);
	assert.equal(main.querySelector('.card'), a);
	const byTag = Array.from(main.getElementsByTagName('main'));
	assert.equal(byTag.length, 1);
	assert.equal(byTag[0], a);
	const byCls = Array.from(main.getElementsByClassName('card'));
	assert.equal(byCls.length, 2);
	assert.equal(byCls[0], a);
	assert.equal(byCls[1], b);
});
