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

test('dispatchEvent inlined path walk and shared EMPTY_EVENT_PATH preserve shadow, composed, exposedDocument, and composedPath semantics', () => {
	const doc = new VirtualDocument();
	const fakeDoc = { name: 'exposed-doc' };
	const fakeWin = { name: 'exposed-win' };
	doc._exposedDocument = fakeDoc;
	doc._windowObject = fakeWin;
	doc._windowEventTarget = doc.createElement('window-stub');

	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const host = doc.createElement('x-host');
	const sr = host.attachShadow({ mode: 'open' });
	const inner = doc.createElement('span');
	sr.appendChild(inner);
	doc.appendChild(html);
	html.appendChild(body);
	body.appendChild(host);

	// Empty composedPath returns a fresh array (never leaks shared sentinel)
	const emptyEv = new VirtualEvent('x');
	const cp1 = emptyEv.composedPath();
	cp1.push(host);
	assert.deepEqual(emptyEv.composedPath(), []);

	// Uncomposed event stops at ShadowRoot
	let seenHost = false;
	host.addEventListener('local', () => {
		seenHost = true;
	});
	inner.dispatchEvent(
		new VirtualEvent('local', { bubbles: true, composed: false }),
	);
	assert.equal(seenHost, false);

	// Composed event crosses ShadowRoot and maps exposedDocument + windowObject
	let capturedPath = null;
	body.addEventListener('cross', (e) => {
		capturedPath = e.composedPath();
	});
	const crossEv = new VirtualEvent('cross', { bubbles: true, composed: true });
	inner.dispatchEvent(crossEv);
	assert.ok(Array.isArray(capturedPath));
	assert.equal(capturedPath.includes(fakeDoc), true);
	assert.equal(capturedPath.includes(fakeWin), true);
	assert.equal(capturedPath[0], inner);
	assert.deepEqual(crossEv.composedPath(), []);
});
