import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('on<event> IDL handler preserves registration slot order and return-false cancel semantics', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	const order = [];
	el.onclick = () => order.push('onclick-1');
	el.addEventListener('click', () => order.push('listener-1'));
	el.dispatchEvent(new VirtualEvent('click'));
	assert.deepEqual(order, ['onclick-1', 'listener-1']);

	// Overwriting onclick preserves its original slot before listener-1.
	order.length = 0;
	el.onclick = () => order.push('onclick-2');
	el.dispatchEvent(new VirtualEvent('click'));
	assert.deepEqual(order, ['onclick-2', 'listener-1']);

	// Returning false from the handler slot prevents default on cancelable events.
	el.onclick = () => false;
	const cancelEv = new VirtualEvent('click', { cancelable: true });
	assert.equal(el.dispatchEvent(cancelEv), false);
	assert.equal(cancelEv.defaultPrevented, true);

	// Clearing onclick removes its listener slot.
	order.length = 0;
	el.onclick = null;
	el.dispatchEvent(new VirtualEvent('click'));
	assert.deepEqual(order, ['listener-1']);
});
