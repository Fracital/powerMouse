import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualNamedNodeMap } from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualNamedNodeMap.getNamedItem does O(1) lookup and tracks live updates/removals', async () => {
	const { VirtualDocument, VirtualNamedNodeMap } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	for (let i = 0; i < 12; i++) {
		el.setAttribute(`data-k${i}`, `val-${i}`);
	}
	el.setAttribute('class', 'card active');

	const map = new VirtualNamedNodeMap(el);
	const a5 = map.getNamedItem('DATA-K5');
	assert.ok(a5);
	assert.equal(a5.value, 'val-5');
	// Repeat lookup returns the same VirtualAttr wrapper.
	assert.equal(map.getNamedItem('data-k5'), a5);

	assert.equal(map.getNamedItem('class')?.value, 'card active');
	assert.equal(map.getNamedItem('missing'), null);
	assert.equal(map.length, 13);

	// Removing on the element invalidates the cached VirtualAttr wrapper.
	el.removeAttribute('data-k5');
	assert.equal(map.getNamedItem('data-k5'), null);
	assert.equal(a5.ownerElement, null);
	assert.equal(map.length, 12);
});
