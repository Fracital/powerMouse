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

test('VirtualEvent.isTrusted is an own non-configurable accessor sharing one getter', async () => {
	const { VirtualEvent, markTrustedEvent } = await loadVdom();

	const e1 = new VirtualEvent('click');
	const e2 = new VirtualEvent('input');

	const d1 = Object.getOwnPropertyDescriptor(e1, 'isTrusted');
	const d2 = Object.getOwnPropertyDescriptor(e2, 'isTrusted');

	assert.ok(d1);
	assert.ok(d2);
	assert.equal(d1.enumerable, true);
	assert.equal(d1.configurable, false);
	assert.equal(d1.set, undefined);
	assert.equal(typeof d1.get, 'function');
	assert.equal(d1.get, d2.get);

	assert.equal(e1.isTrusted, false);
	assert.equal(e2.isTrusted, false);

	if (typeof markTrustedEvent === 'function') {
		markTrustedEvent(e1);
		assert.equal(e1.isTrusted, true);
		assert.equal(e2.isTrusted, false);
		e1.initEvent('reset', false, false);
		assert.equal(e1.isTrusted, false);
	}
});
