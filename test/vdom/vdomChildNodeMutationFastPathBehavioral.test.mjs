import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

const childIds = (parent) =>
	Array.from(parent.childNodes).map((n) =>
		n.nodeType === 1 ? n.id : `#text:${n.data}`,
	);

test('prepend, replaceChildren, before, after, and replaceWith single/zero-arg fast paths preserve exact DOM ordering', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body><div id="p"><span id="a"></span><span id="b"></span><span id="c"></span></div></body></html>',
		'https://example.com/',
	);
	const p = doc.getElementById('p');
	const a = doc.getElementById('a');
	const b = doc.getElementById('b');
	const c = doc.getElementById('c');

	// Zero-arg no-ops and empty replaceChildren.
	p.prepend();
	a.before();
	c.after();
	assert.deepEqual(childIds(p), ['a', 'b', 'c']);

	// before/after with adjacent sibling moves stay stable.
	b.before(a);
	assert.deepEqual(childIds(p), ['a', 'b', 'c']);
	b.after(c);
	assert.deepEqual(childIds(p), ['a', 'b', 'c']);
	c.before(a);
	assert.deepEqual(childIds(p), ['b', 'a', 'c']);
	a.after(b);
	assert.deepEqual(childIds(p), ['a', 'b', 'c']);

	// Single string and single node replaceWith/prepend.
	b.replaceWith('mid');
	assert.deepEqual(childIds(p), ['a', '#text:mid', 'c']);
	a.replaceWith(a);
	assert.deepEqual(childIds(p), ['a', '#text:mid', 'c']);
	const x = doc.createElement('i');
	x.id = 'x';
	p.prepend(x);
	assert.deepEqual(childIds(p), ['x', 'a', '#text:mid', 'c']);

	// Zero-arg replaceWith removes node; zero-arg replaceChildren clears parent.
	x.replaceWith();
	assert.deepEqual(childIds(p), ['a', '#text:mid', 'c']);
	p.replaceChildren();
	assert.deepEqual(childIds(p), []);
});
