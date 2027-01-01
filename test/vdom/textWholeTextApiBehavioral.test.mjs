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

test('Text.wholeText concatenates contiguous text siblings and stops at non-text nodes', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	const t1 = doc.createTextNode('a');
	const t2 = doc.createTextNode('b');
	const t3 = doc.createTextNode('c');
	const cmt = doc.createComment('sep');
	const t4 = doc.createTextNode('d');
	const br = doc.createElement('br');
	const t5 = doc.createTextNode('e');

	el.appendChild(t1);
	el.appendChild(t2);
	el.appendChild(t3);
	el.appendChild(cmt);
	el.appendChild(t4);
	el.appendChild(br);
	el.appendChild(t5);

	assert.equal(t1.wholeText, 'abc');
	assert.equal(t2.wholeText, 'abc');
	assert.equal(t3.wholeText, 'abc');
	assert.equal(t4.wholeText, 'd');
	assert.equal(t5.wholeText, 'e');

	const detached = doc.createTextNode('solo');
	assert.equal(detached.wholeText, 'solo');
});
