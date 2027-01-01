import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIndexedDbAndWorkers() {
	const entry = path.resolve('src/realm/mdnIndexedDbAndWorkers.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualEventTarget.dispatchEvent honors stopImmediatePropagation and cancelBubble', async () => {
	const { VirtualEvent, VirtualEventTarget } = await loadIndexedDbAndWorkers();

	const target = new VirtualEventTarget();
	const calls = [];
	target.addEventListener('ping', (ev) => {
		calls.push(1);
		ev.stopImmediatePropagation();
	});
	target.addEventListener('ping', () => {
		calls.push(2);
	});

	const ev = new VirtualEvent('ping', { cancelable: true });
	assert.equal(ev.cancelBubble, false);
	const ok = target.dispatchEvent(ev);
	assert.equal(ok, true);
	assert.deepEqual(calls, [1]);
	assert.equal(ev.cancelBubble, true);

	// Re-dispatching the same event clears the immediate stop flag cleanly
	const calls2 = [];
	const target2 = new VirtualEventTarget();
	target2.addEventListener('ping', (e) => {
		calls2.push('a');
		e.stopPropagation();
	});
	target2.addEventListener('ping', () => {
		calls2.push('b');
	});
	const ev2 = new VirtualEvent('ping');
	target2.dispatchEvent(ev2);
	assert.deepEqual(calls2, ['a', 'b']);
	assert.equal(ev2.cancelBubble, true);

	// on<type> handler calling stopImmediatePropagation stops addEventListener callbacks
	const calls3 = [];
	const target3 = new VirtualEventTarget();
	target3.ontest = (e) => {
		calls3.push('prop');
		e.stopImmediatePropagation();
	};
	target3.addEventListener('test', () => {
		calls3.push('listener');
	});
	target3.dispatchEvent(new VirtualEvent('test'));
	assert.deepEqual(calls3, ['prop']);
});
