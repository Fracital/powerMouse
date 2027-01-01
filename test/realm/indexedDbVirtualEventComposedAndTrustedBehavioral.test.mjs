import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMod() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualEvent sets composed from init and defaults isTrusted to false', async () => {
	const { VirtualEvent } = await loadMod();

	const basic = new VirtualEvent('test');
	assert.equal(basic.type, 'test');
	assert.equal(basic.bubbles, false);
	assert.equal(basic.cancelable, false);
	assert.equal(basic.composed, false);
	assert.equal(basic.isTrusted, false);

	const custom = new VirtualEvent('custom', {
		bubbles: true,
		cancelable: true,
		composed: true,
	});
	assert.equal(custom.bubbles, true);
	assert.equal(custom.cancelable, true);
	assert.equal(custom.composed, true);
	assert.equal(custom.isTrusted, false);

	const trusted = new VirtualEvent('internal', { isTrusted: true });
	assert.equal(trusted.isTrusted, true);
	assert.equal(trusted.composed, false);
});
