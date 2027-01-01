import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnDomCore.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualTreeWalker traverses with whatToShow, FILTER_ACCEPT/SKIP/REJECT, parentNode, nextNode, and previousNode', async () => {
	const { VirtualDOMParser, VirtualNodeFilter, VirtualTreeWalker } =
		await loadDomCore();
	const doc = new VirtualDOMParser().parseFromString(
		'<root><section id="skip"><span>inside-skip</span></section><div id="reject"><p>hidden</p></div><article id="keep"><em id="leaf">ok</em></article></root>',
		'text/xml',
	);
	const root = doc.documentElement;
	assert.ok(root);

	const filter = (node) => {
		const id = node.getAttribute?.('id');
		if (id === 'skip') return VirtualNodeFilter.FILTER_SKIP;
		if (id === 'reject') return VirtualNodeFilter.FILTER_REJECT;
		return VirtualNodeFilter.FILTER_ACCEPT;
	};

	const walker = new VirtualTreeWalker(
		root,
		VirtualNodeFilter.SHOW_ELEMENT,
		filter,
	);

	const forward = [];
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		forward.push(
			n.tagName + (n.getAttribute('id') ? `#${n.getAttribute('id')}` : ''),
		);
	}
	assert.deepEqual(forward, ['span', 'article#keep', 'em#leaf']);

	const backward = [];
	for (let n = walker.previousNode(); n; n = walker.previousNode()) {
		backward.push(
			n.tagName + (n.getAttribute('id') ? `#${n.getAttribute('id')}` : ''),
		);
	}
	assert.deepEqual(backward, ['article#keep', 'span']);

	// parentNode walks up to accepted non-root ancestor, then returns null
	walker.currentNode = root.querySelector('#leaf');
	const parent = walker.parentNode();
	assert.equal(parent?.getAttribute('id'), 'keep');
	assert.equal(walker.parentNode(), null);

	// Object filter ({ acceptNode }) works identically for firstChild/lastChild/nextSibling
	const objWalker = new VirtualTreeWalker(
		root,
		VirtualNodeFilter.SHOW_ELEMENT,
		{ acceptNode: filter },
	);
	assert.equal(objWalker.firstChild()?.tagName, 'span');
	assert.equal(objWalker.nextSibling()?.getAttribute('id'), 'keep');
	assert.equal(objWalker.previousSibling()?.tagName, 'span');
	objWalker.currentNode = root;
	assert.equal(objWalker.lastChild()?.getAttribute('id'), 'keep');

	// Re-entrant filter invocation throws InvalidStateError
	const badWalker = new VirtualTreeWalker(
		root,
		VirtualNodeFilter.SHOW_ELEMENT,
		() => {
			return badWalker.nextNode()
				? VirtualNodeFilter.FILTER_ACCEPT
				: VirtualNodeFilter.FILTER_SKIP;
		},
	);
	assert.throws(
		() => badWalker.nextNode(),
		(err) => err && err.name === 'InvalidStateError',
	);
});
