import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualXMLSerializer,
					VirtualRange,
					VirtualShadowRoot,
				} from './src/vdom/mdnDomCore.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualXMLSerializer serializes elements, attributes, and text nodes with escaping', async () => {
	const { VirtualXMLSerializer, VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');
	div.setAttribute('id', 'a');
	div.setAttribute('data-x', '1"2');
	div.appendChild(doc.createTextNode('hello <world> & friends'));

	const xml = new VirtualXMLSerializer().serializeToString(div);
	assert.equal(
		xml,
		'<div id="a" data-x="1&quot;2">hello &lt;world&gt; &amp; friends</div>',
	);
});

test('VirtualRange manages boundaries, collapse, cloneRange, and toString', async () => {
	const { VirtualRange, VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const p = doc.createElement('p');
	const t = doc.createTextNode('abcdef');
	p.appendChild(t);

	const range = new VirtualRange();
	range.setStart(t, 1);
	range.setEnd(t, 4);
	assert.equal(range.collapsed, false);
	assert.equal(range.toString(), 'bcd');

	const cloned = range.cloneRange();
	assert.notEqual(cloned, range);
	assert.equal(cloned.toString(), 'bcd');

	range.collapse(true);
	assert.equal(range.collapsed, true);
	assert.equal(range.startOffset, 1);
	assert.equal(range.endOffset, 1);

	range.selectNodeContents(p);
	assert.equal(range.startContainer, p);
	assert.equal(range.startOffset, 0);
	assert.equal(range.endOffset, 1);
	assert.equal(range.toString(), 'abcdef');
});

test('VirtualShadowRoot exposes mode, host, and delegatesFocus', async () => {
	const { VirtualShadowRoot, VirtualDocument } = await loadModule();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const sr = new VirtualShadowRoot(host, {
		mode: 'open',
		delegatesFocus: true,
	});
	assert.equal(sr.mode, 'open');
	assert.equal(sr.host, host);
	assert.equal(sr.delegatesFocus, true);
});
