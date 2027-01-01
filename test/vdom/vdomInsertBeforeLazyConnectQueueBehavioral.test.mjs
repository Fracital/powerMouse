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

test('connected inserts without mutationSink or hooks bump layoutMutationVersion and sync nodes', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	doc.mutationSink = null;
	doc.customElementHooks = undefined;
	doc._onAdSlotCandidate = undefined;

	const root = doc.createElement('div');
	doc.appendChild(root);

	const a = doc.createElement('span');
	const va = doc._layoutMutationVersion;
	root.appendChild(a);
	assert.equal(doc._layoutMutationVersion, va + 1);
	assert.equal(a.isConnected, true);
	assert.equal(a._hostChildSynced, true);

	const b = doc.createElement('span');
	const vb = doc._layoutMutationVersion;
	root.insertBefore(b, a);
	assert.equal(doc._layoutMutationVersion, vb + 1);
	assert.equal(b.isConnected, true);
	assert.equal(b._hostChildSynced, true);

	const frag = doc.createDocumentFragment();
	const c = doc.createElement('p');
	const d = doc.createElement('em');
	frag.appendChild(c);
	frag.appendChild(d);
	const vf = doc._layoutMutationVersion;
	root.appendChild(frag);
	assert.equal(doc._layoutMutationVersion, vf + 2);
	assert.equal(c.isConnected, true);
	assert.equal(d.isConnected, true);
	assert.equal(c._hostChildSynced, true);
	assert.equal(d._hostChildSynced, true);

	const expected = [b, a, c, d];
	const actual = Array.from(root.childNodes);
	assert.equal(actual.length, expected.length);
	assert.equal(
		actual.every((el, i) => el === expected[i]),
		true,
	);
});

test('connected inserts with mutationSink emit append and insertBefore events', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const events = [];
	doc.mutationSink = (ev) => {
		events.push(ev);
	};

	const v0 = doc._layoutMutationVersion;
	const a = doc.createElement('span');
	root.appendChild(a);
	const b = doc.createElement('span');
	root.insertBefore(b, a);

	const frag = doc.createDocumentFragment();
	const c = doc.createElement('b');
	const d = doc.createElement('i');
	frag.appendChild(c);
	frag.appendChild(d);
	root.insertBefore(frag, a);

	assert.equal(doc._layoutMutationVersion, v0 + 8);
	const insertEvents = events.filter(
		(ev) => ev.kind === 'append' || ev.kind === 'insertBefore',
	);
	assert.deepEqual(insertEvents, [
		{ kind: 'append', parentId: root.nodeId, childId: a.nodeId },
		{
			kind: 'insertBefore',
			parentId: root.nodeId,
			childId: b.nodeId,
			refId: a.nodeId,
		},
		{
			kind: 'insertBefore',
			parentId: root.nodeId,
			childId: c.nodeId,
			refId: a.nodeId,
		},
		{
			kind: 'insertBefore',
			parentId: root.nodeId,
			childId: d.nodeId,
			refId: a.nodeId,
		},
	]);
});

test('connected inserts still invoke customElementHooks.onConnected and _onAdSlotCandidate in tree order', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const connected = [];
	const adSlots = [];
	doc.customElementHooks = {
		onConnected(el) {
			connected.push(el.localName);
		},
	};
	doc._onAdSlotCandidate = (el) => {
		adSlots.push(el.localName);
	};

	const outer = doc.createElement('section');
	const inner = doc.createElement('article');
	outer.appendChild(inner);
	root.appendChild(outer);

	assert.deepEqual(connected, ['section', 'article']);
	assert.deepEqual(adSlots, ['section', 'article']);

	const frag = doc.createDocumentFragment();
	const header = doc.createElement('header');
	const nav = doc.createElement('nav');
	header.appendChild(nav);
	frag.appendChild(header);
	root.appendChild(frag);

	assert.deepEqual(connected, ['section', 'article', 'header', 'nav']);
	assert.deepEqual(adSlots, ['section', 'article', 'header', 'nav']);

	doc._onSubtreeConnected(outer);
	assert.deepEqual(connected, [
		'section',
		'article',
		'header',
		'nav',
		'section',
		'article',
	]);
	assert.deepEqual(adSlots, [
		'section',
		'article',
		'header',
		'nav',
		'section',
		'article',
	]);
});
