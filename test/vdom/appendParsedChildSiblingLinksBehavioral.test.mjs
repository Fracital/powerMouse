import test from 'node:test';
import assert from 'node:assert/strict';

const { VirtualDocument } = await import('../../dist/vdom.mjs');

test('innerHTML parsed subtrees link _prevSibling and _nextSibling for traversal and CSS selectors', () => {
	const doc = new VirtualDocument();
	const container = doc.createElement('div');
	doc.appendChild(container);
	container.innerHTML =
		'<ul id="list"><li id="l1">a</li><li id="l2">b</li><li id="l3">c</li></ul><div id="p"><span id="s1"></span><p id="m"></p><b id="b1"></b></div>';

	const l1 = doc.getElementById('l1');
	const l2 = doc.getElementById('l2');
	const l3 = doc.getElementById('l3');
	assert.equal(l1?.previousSibling, null);
	assert.equal(l1?.nextSibling, l2);
	assert.equal(l2?.previousSibling, l1);
	assert.equal(l2?.nextSibling, l3);
	assert.equal(l3?.previousSibling, l2);
	assert.equal(l3?.nextSibling, null);

	const ids = (selector) =>
		Array.from(doc.querySelectorAll(selector), (el) => el.id);
	assert.deepEqual(ids('#list > li:first-child'), ['l1']);
	assert.deepEqual(ids('#list > li:last-child'), ['l3']);
	assert.deepEqual(ids('#list > li:only-child'), []);
	assert.deepEqual(ids('#list > li:nth-child(2)'), ['l2']);
	assert.deepEqual(ids('#l1 + li'), ['l2']);
	assert.deepEqual(ids('#l1 ~ li'), ['l2', 'l3']);
	assert.deepEqual(ids('#s1 + p'), ['m']);
	assert.equal(doc.getElementById('m')?.previousElementSibling?.id, 's1');
	assert.equal(doc.getElementById('m')?.nextElementSibling?.id, 'b1');
});

test('detached element innerHTML links sibling pointers before insertion', () => {
	const doc = new VirtualDocument();
	const wrap = doc.createElement('div');
	wrap.innerHTML = '<div id="a"></div><div id="b"></div><div id="c"></div>';
	assert.equal(wrap.querySelector('#a')?.nextElementSibling?.id, 'b');
	assert.equal(wrap.querySelector('#b')?.previousElementSibling?.id, 'a');
	assert.deepEqual(
		Array.from(wrap.querySelectorAll('#a + div'), (el) => el.id),
		['b'],
	);
	assert.deepEqual(
		Array.from(wrap.querySelectorAll('#a ~ div'), (el) => el.id),
		['b', 'c'],
	);
});
