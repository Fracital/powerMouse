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

test('VirtualAbortController and VirtualAbortSignal enforce reason, throwIfAborted, and static factories', async () => {
	const { VirtualAbortController, VirtualAbortSignal } = await loadDomCore();

	// Default AbortError reason, throwIfAborted, onabort + listener, idempotent abort
	const ctrl = new VirtualAbortController();
	assert.equal(ctrl.signal.aborted, false);
	assert.equal(ctrl.signal.reason, undefined);
	ctrl.signal.throwIfAborted();

	const seen = [];
	ctrl.signal.onabort = () => seen.push('onabort');
	ctrl.signal.addEventListener('abort', () => seen.push('listener'));

	ctrl.abort();
	assert.equal(ctrl.signal.aborted, true);
	assert.equal(ctrl.signal.reason?.name, 'AbortError');
	assert.deepEqual(seen, ['onabort', 'listener']);
	assert.throws(
		() => ctrl.signal.throwIfAborted(),
		(e) => e.name === 'AbortError',
	);

	// Second abort is a no-op and preserves original reason
	const firstReason = ctrl.signal.reason;
	ctrl.abort('second');
	assert.equal(ctrl.signal.reason, firstReason);
	assert.deepEqual(seen, ['onabort', 'listener']);

	// AbortSignal.abort with custom reason (including falsy 0 / null)
	const sCustom = VirtualAbortSignal.abort('stop');
	assert.equal(sCustom.aborted, true);
	assert.equal(sCustom.reason, 'stop');
	assert.equal(VirtualAbortSignal.abort(0).reason, 0);
	assert.equal(VirtualAbortSignal.abort(null).reason, null);

	// AbortSignal.timeout validation and TimeoutError firing
	assert.throws(() => VirtualAbortSignal.timeout(-1), TypeError);
	assert.throws(() => VirtualAbortSignal.timeout(NaN), TypeError);
	const tSig = VirtualAbortSignal.timeout(5);
	assert.equal(tSig.aborted, false);
	await new Promise((resolve) => tSig.addEventListener('abort', resolve));
	assert.equal(tSig.aborted, true);
	assert.equal(tSig.reason?.name, 'TimeoutError');

	// AbortSignal.any with already-aborted signal and live propagation + cleanup
	const pre = VirtualAbortSignal.any([
		new VirtualAbortController().signal,
		VirtualAbortSignal.abort('already'),
	]);
	assert.equal(pre.aborted, true);
	assert.equal(pre.reason, 'already');

	const c1 = new VirtualAbortController();
	const c2 = new VirtualAbortController();
	const anySig = VirtualAbortSignal.any([c1.signal, c2.signal]);
	assert.equal(anySig.aborted, false);
	c1.abort('first');
	assert.equal(anySig.aborted, true);
	assert.equal(anySig.reason, 'first');
	c2.abort('second');
	assert.equal(anySig.reason, 'first');
});
