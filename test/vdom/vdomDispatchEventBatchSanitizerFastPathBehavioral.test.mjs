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

test('dispatchEvent direct field store and batched stack sanitizer preserve phases, overrides, and nesting', () => {
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const parent = doc.createElement('div');
	const child = doc.createElement('button');
	doc.appendChild(html);
	html.appendChild(body);
	body.appendChild(parent);
	parent.appendChild(child);

	const prevPrepare = Error.prepareStackTrace;
	const log = [];
	parent.addEventListener(
		'click',
		(e) => {
			log.push(`p-cap:${e.eventPhase}:${e.currentTarget === parent}`);
		},
		true,
	);
	child.addEventListener('click', (e) => {
		log.push(`c-tgt:${e.eventPhase}:${e.target === child}`);
	});
	parent.addEventListener('click', (e) => {
		log.push(`p-bub:${e.eventPhase}:${e.target === child}`);
	});

	const ev = new VirtualEvent('click', { bubbles: true, cancelable: true });
	assert.equal(child.dispatchEvent(ev), true);
	assert.deepEqual(log, ['p-cap:1:true', 'c-tgt:2:true', 'p-bub:3:true']);
	assert.equal(ev.currentTarget, null);
	assert.equal(ev.eventPhase, 0);
	assert.equal(Error.prepareStackTrace, prevPrepare);

	// Non-writable configurable own override still updates safely via fallback
	const custom = new VirtualEvent('ping', { bubbles: true });
	Object.defineProperty(custom, 'target', {
		value: null,
		writable: false,
		configurable: true,
		enumerable: true,
	});
	let seenTarget = null;
	child.addEventListener('ping', (e) => {
		seenTarget = e.target;
	});
	child.dispatchEvent(custom);
	assert.equal(seenTarget, child);
	assert.equal(Error.prepareStackTrace, prevPrepare);

	// Non-writable non-configurable override does not throw during dispatch
	const locked = new VirtualEvent('locked', { bubbles: false });
	Object.defineProperty(locked, 'eventPhase', {
		value: 0,
		writable: false,
		configurable: false,
		enumerable: true,
	});
	let lockedFired = false;
	child.addEventListener('locked', () => {
		lockedFired = true;
	});
	child.dispatchEvent(locked);
	assert.equal(lockedFired, true);
	assert.equal(Error.prepareStackTrace, prevPrepare);

	// Nested dispatchEvent restores prepareStackTrace cleanly after both complete
	let innerFired = false;
	child.addEventListener('outer', () => {
		child.dispatchEvent(new VirtualEvent('inner', { bubbles: false }));
	});
	child.addEventListener('inner', () => {
		innerFired = true;
	});
	child.dispatchEvent(new VirtualEvent('outer', { bubbles: false }));
	assert.equal(innerFired, true);
	assert.equal(Error.prepareStackTrace, prevPrepare);
});
