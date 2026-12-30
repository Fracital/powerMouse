import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDocument,
					VirtualMutationObserver,
				} from './src/vdom/VirtualDOM.ts';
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

test('VirtualMutationObserver records childList, attributes, and characterData with subtree/filter/oldValue', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadModules();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const child = doc.createElement('span');
	const text = doc.createTextNode('old');
	child.appendChild(text);
	root.appendChild(child);

	const mo = new VirtualMutationObserver(() => {});
	mo.observe(root, {
		childList: true,
		attributes: true,
		attributeOldValue: true,
		attributeFilter: ['data-a'],
		characterData: true,
		characterDataOldValue: true,
		subtree: true,
	});

	child.setAttribute('data-a', '1');
	child.setAttribute('data-ignored', 'x');
	text.data = 'new';
	const extra = doc.createElement('b');
	child.appendChild(extra);

	const recs = mo.takeRecords();
	assert.equal(recs.length, 3);
	assert.equal(recs[0].type, 'attributes');
	assert.equal(recs[0].attributeName, 'data-a');
	assert.equal(recs[1].type, 'characterData');
	assert.equal(recs[1].oldValue, 'old');
	assert.equal(recs[2].type, 'childList');
	assert.equal(recs[2].addedNodes[0], extra);

	assert.deepEqual(mo.takeRecords(), []);
	mo.disconnect();
	child.setAttribute('data-a', '2');
	assert.deepEqual(mo.takeRecords(), []);
});
