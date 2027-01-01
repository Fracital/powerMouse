import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('detached class and attribute mutations do not bump document class/attr caches', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	doc
		.appendChild(doc.createElement('html'))
		.appendChild(doc.createElement('body'));

	const live = doc.createElement('div');
	live.setAttribute('class', 'card');
	live.setAttribute('data-role', 'item');
	doc.body.appendChild(live);

	// Warm both class and attr query caches.
	assert.equal(doc.getElementsByClassName('card').length, 1);
	assert.equal(doc.querySelectorAll('[data-role="item"]').length, 1);

	let classBumps = 0;
	let attrBumps = 0;
	const origBumpClass = doc._bumpClassCache.bind(doc);
	const origBumpAttr = doc._bumpAttrCache.bind(doc);
	doc._bumpClassCache = (...args) => {
		classBumps++;
		return origBumpClass(...args);
	};
	doc._bumpAttrCache = (...args) => {
		attrBumps++;
		return origBumpAttr(...args);
	};

	// Detached element mutations must not bump document caches.
	const detached = doc.createElement('div');
	detached.setAttribute('class', 'card');
	detached.setAttribute('data-role', 'item');
	detached.removeAttribute('class');
	detached.removeAttribute('data-role');
	assert.equal(classBumps, 0);
	assert.equal(attrBumps, 0);

	// Document queries remain accurate.
	assert.equal(doc.getElementsByClassName('card').length, 1);
	assert.equal(doc.querySelectorAll('[data-role="item"]').length, 1);

	// Connected element mutations still bump and invalidate caches.
	live.setAttribute('class', 'other');
	live.setAttribute('data-role', 'changed');
	assert.ok(classBumps >= 1);
	assert.ok(attrBumps >= 1);
	assert.equal(doc.getElementsByClassName('card').length, 0);
	assert.equal(doc.getElementsByClassName('other').length, 1);
	assert.equal(doc.querySelectorAll('[data-role="item"]').length, 0);
	assert.equal(doc.querySelectorAll('[data-role="changed"]').length, 1);

	// Attaching a detached element with matching class/attr makes it visible immediately.
	detached.setAttribute('class', 'other');
	detached.setAttribute('data-role', 'changed');
	doc.body.appendChild(detached);
	assert.equal(doc.getElementsByClassName('other').length, 2);
	assert.equal(doc.querySelectorAll('[data-role="changed"]').length, 2);

	// Removing class/attr from connected element bumps and invalidates.
	classBumps = 0;
	attrBumps = 0;
	live.removeAttribute('class');
	live.removeAttribute('data-role');
	assert.equal(classBumps, 1);
	// Both 'class' and 'data-role' trigger _bumpAttrCache when _attrQueryNames is non-empty.
	assert.equal(attrBumps, 2);
	assert.equal(doc.getElementsByClassName('other').length, 1);
	assert.equal(doc.querySelectorAll('[data-role="changed"]').length, 1);
});
