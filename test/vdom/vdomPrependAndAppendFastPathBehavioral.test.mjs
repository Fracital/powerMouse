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

test('prepend inserts single, multiple, and string nodes in exact order without fragment churn', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const tail = doc.createElement('span');
	root.appendChild(tail);

	root.prepend();
	assert.equal(root.childNodes.length, 1);

	const a = doc.createElement('em');
	root.prepend(a);
	assert.equal(root.childNodes[0], a);
	assert.equal(root.childNodes[1], tail);

	const b = doc.createElement('b');
	const c = doc.createElement('i');
	root.prepend(b, 'mid', c);
	assert.equal(root.childNodes.length, 5);
	assert.equal(root.childNodes[0], b);
	assert.equal(root.childNodes[1].textContent, 'mid');
	assert.equal(root.childNodes[2], c);
	assert.equal(root.childNodes[3], a);
	assert.equal(root.childNodes[4], tail);

	// With active MutationObserver, prepend still batches via fragment.
	const records = [];
	const obs = new VirtualMutationObserver((list) => records.push(...list));
	obs.observe(root, { childList: true });
	const d = doc.createElement('u');
	const e = doc.createElement('s');
	root.prepend(d, e);
	obs.disconnect();
	assert.equal(root.childNodes[0], d);
	assert.equal(root.childNodes[1], e);
	assert.equal(root.childNodes[2], b);
});
