import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualEvent } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualDOM event dispatch supports capture, target, bubble, once, and stopImmediatePropagation', async () => {
	const { VirtualDocument, VirtualEvent } = await loadModules();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	parent.appendChild(child);
	doc.appendChild(parent);

	const order = [];
	parent.addEventListener('click', () => order.push('parent-capture'), {
		capture: true,
	});
	child.addEventListener('click', () => order.push('child-once'), {
		once: true,
	});
	child.addEventListener('click', () => order.push('child-target'));
	parent.addEventListener('click', () => order.push('parent-bubble'));

	const ev1 = new VirtualEvent('click', { bubbles: true, cancelable: true });
	assert.equal(child.dispatchEvent(ev1), true);
	assert.deepEqual(order, [
		'parent-capture',
		'child-once',
		'child-target',
		'parent-bubble',
	]);

	order.length = 0;
	const ev2 = new VirtualEvent('click', { bubbles: true });
	child.dispatchEvent(ev2);
	assert.deepEqual(order, ['parent-capture', 'child-target', 'parent-bubble']);

	// stopImmediatePropagation halts remaining listeners on same target & bubbling.
	const stopOrder = [];
	const a = doc.createElement('div');
	const b = doc.createElement('span');
	a.appendChild(b);
	b.addEventListener('x', (e) => {
		stopOrder.push('first');
		e.stopImmediatePropagation();
	});
	b.addEventListener('x', () => stopOrder.push('second'));
	a.addEventListener('x', () => stopOrder.push('parent'));
	b.dispatchEvent(new VirtualEvent('x', { bubbles: true }));
	assert.deepEqual(stopOrder, ['first']);
});

test('VirtualDOM event dispatch handles listener removal during dispatch and preventDefault', async () => {
	const { VirtualDocument, VirtualEvent } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('button');

	const calls = [];
	const second = () => calls.push('second');
	const first = () => {
		calls.push('first');
		el.removeEventListener('tap', second);
	};
	el.addEventListener('tap', first);
	el.addEventListener('tap', second);
	el.dispatchEvent(new VirtualEvent('tap'));
	assert.equal(calls[0], 'first');

	el.addEventListener('sub', (e) => e.preventDefault());
	assert.equal(
		el.dispatchEvent(new VirtualEvent('sub', { cancelable: true })),
		false,
	);
	assert.equal(
		el.dispatchEvent(new VirtualEvent('sub', { cancelable: false })),
		true,
	);
});
