import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, VirtualEvent } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('_hasOnAttr fast path skips inline attribute lookups when absent and tracks added, overwritten, cloned, and removed on* attrs', () => {
	const doc = new VirtualDocument();
	const btn = doc.createElement('button');
	btn.setAttribute('class', 'primary');
	btn.setAttribute('data-id', '42');
	doc.appendChild(btn);

	assert.equal(btn._hasOnAttr, false);
	assert.equal(btn._getEventHandler('click'), null);
	assert.equal(btn._hasListenersFor('click', 3), false);

	// Adding inline onclick enables the lookup and fires on dispatchEvent
	let calls = 0;
	doc._windowObject = {
		Function,
		bump: () => {
			calls++;
		},
	};
	btn.setAttribute('onclick', 'this.ownerDocument._windowObject.bump()');
	assert.equal(btn._hasOnAttr, true);
	assert.equal(btn._hasListenersFor('click', 3), true);
	btn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 1);

	// Overwriting invalidates compiled cache and runs the new handler
	btn.setAttribute(
		'onclick',
		'this.ownerDocument._windowObject.bump(); this.ownerDocument._windowObject.bump();',
	);
	btn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 3);

	// Cloned element copies _hasOnAttr flag
	const cloned = btn.cloneNode(false);
	assert.equal(cloned._hasOnAttr, true);
	assert.equal(cloned._hasListenersFor('click', 3), true);

	// Removing onclick prevents further firing
	btn.removeAttribute('onclick');
	assert.equal(btn._getEventHandler('click'), null);
	assert.equal(btn._hasListenersFor('click', 3), false);
	btn.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 3);
});
