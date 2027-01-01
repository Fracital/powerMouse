import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBridge() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/WorkerDomBridge.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('BridgeDataTransfer ignores invalid dropEffect and effectAllowed values', async () => {
	const { BridgeDataTransfer } = await loadBridge();
	const dt = new BridgeDataTransfer();

	assert.equal(dt.dropEffect, 'none');
	assert.equal(dt.effectAllowed, 'uninitialized');

	for (const valid of ['copy', 'link', 'move', 'none']) {
		dt.dropEffect = valid;
		assert.equal(dt.dropEffect, valid);
	}
	dt.dropEffect = 'copy';
	dt.dropEffect = 'bogus';
	dt.dropEffect = 'COPY';
	dt.dropEffect = '';
	assert.equal(dt.dropEffect, 'copy');

	for (const valid of [
		'none',
		'copy',
		'copyLink',
		'copyMove',
		'link',
		'linkMove',
		'move',
		'all',
		'uninitialized',
	]) {
		dt.effectAllowed = valid;
		assert.equal(dt.effectAllowed, valid);
	}
	dt.effectAllowed = 'copyMove';
	dt.effectAllowed = 'bogus';
	dt.effectAllowed = 'copymove';
	dt.effectAllowed = '';
	assert.equal(dt.effectAllowed, 'copyMove');
});
