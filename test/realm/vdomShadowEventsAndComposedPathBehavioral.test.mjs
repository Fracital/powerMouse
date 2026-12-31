import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('Shadow DOM event propagation, retargeting, and composedPath follow WHATWG DOM rules', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVdom();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const html = doc.createElement('html');
	html.appendChild(body);
	doc.appendChild(html);

	const openHost = doc.createElement('div');
	openHost.id = 'h1';
	const openRoot = openHost.attachShadow({ mode: 'open' });
	const openInner = doc.createElement('span');
	openInner.id = 'in1';
	openRoot.appendChild(openInner);
	body.appendChild(openHost);

	const uncomposedSeen = [];
	openRoot.addEventListener('custom-a', () => uncomposedSeen.push('openRoot'));
	openHost.addEventListener('custom-a', () => uncomposedSeen.push('openHost'));
	openInner.dispatchEvent(
		new VirtualEvent('custom-a', { bubbles: true, composed: false }),
	);
	assert.deepEqual(uncomposedSeen, ['openRoot']);

	const composedOpen = [];
	openRoot.addEventListener('custom-b', (e) => {
		composedOpen.push({
			where: 'openRoot',
			target: e.target?.id,
			path: e.composedPath().map((n) => n.id || n.nodeName),
		});
	});
	openHost.addEventListener('custom-b', (e) => {
		composedOpen.push({
			where: 'openHost',
			target: e.target?.id,
			path: e
				.composedPath()
				.filter((n) => n === openInner || n === openRoot || n === openHost)
				.map((n) => n.id || n.nodeName),
		});
	});
	openInner.dispatchEvent(
		new VirtualEvent('custom-b', { bubbles: true, composed: true }),
	);
	assert.equal(composedOpen.length, 2);
	assert.equal(composedOpen[0].target, 'in1');
	assert.equal(composedOpen[1].target, 'h1');
	assert.deepEqual(composedOpen[1].path, ['in1', '#document-fragment', 'h1']);

	const closedHost = doc.createElement('div');
	closedHost.id = 'h2';
	const closedRoot = closedHost.attachShadow({ mode: 'closed' });
	const closedInner = doc.createElement('span');
	closedInner.id = 'in2';
	closedRoot.appendChild(closedInner);
	body.appendChild(closedHost);

	const composedClosed = [];
	closedRoot.addEventListener('custom-c', (e) => {
		composedClosed.push({
			where: 'closedRoot',
			target: e.target?.id,
		});
	});
	closedHost.addEventListener('custom-c', (e) => {
		composedClosed.push({
			where: 'closedHost',
			target: e.target?.id,
			path: e
				.composedPath()
				.filter(
					(n) => n === closedInner || n === closedRoot || n === closedHost,
				)
				.map((n) => n.id || n.nodeName),
		});
	});
	closedInner.dispatchEvent(
		new VirtualEvent('custom-c', { bubbles: true, composed: true }),
	);
	assert.equal(composedClosed.length, 2);
	assert.equal(composedClosed[0].target, 'in2');
	assert.equal(composedClosed[1].target, 'h2');
	assert.deepEqual(composedClosed[1].path, ['h2']);
});

test('dispatchEvent resets event state, allows re-dispatch, and throws InvalidStateError on re-entry', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVdom();
	const doc = new VirtualDocument();
	const body = doc.createElement('body');
	const html = doc.createElement('html');
	html.appendChild(body);
	doc.appendChild(html);
	const el = doc.createElement('div');
	body.appendChild(el);

	const ev = new VirtualEvent('ping', { bubbles: true });
	let calls = 0;
	let reentryError = null;
	el.addEventListener('ping', () => {
		calls++;
		if (calls === 1) {
			try {
				el.dispatchEvent(ev);
			} catch (err) {
				reentryError = err;
			}
		}
	});

	assert.equal(el.dispatchEvent(ev), true);
	assert.equal(calls, 1);
	assert.ok(reentryError);
	assert.equal(reentryError.name, 'InvalidStateError');

	assert.equal(ev.eventPhase, 0);
	assert.equal(ev.currentTarget, null);
	assert.deepEqual(ev.composedPath(), []);

	assert.equal(el.dispatchEvent(ev), true);
	assert.equal(calls, 2);
	assert.equal(ev.eventPhase, 0);
	assert.equal(ev.currentTarget, null);
	assert.deepEqual(ev.composedPath(), []);
});
