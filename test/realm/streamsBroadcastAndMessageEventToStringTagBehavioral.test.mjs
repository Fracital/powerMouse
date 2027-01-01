import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnStreamsCrypto.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualBroadcastChannel and VirtualMessageEvent expose Symbol.toStringTag', async () => {
	const {
		VirtualBroadcastChannel,
		VirtualBroadcastChannelHub,
		VirtualMessageEvent,
	} = await loadStreamsCrypto();

	const hub = new VirtualBroadcastChannelHub();
	const bc = new VirtualBroadcastChannel('updates', {
		origin: 'https://example.test',
		hub,
	});
	const ev = new VirtualMessageEvent('message', { data: 'hi' });

	assert.equal(bc[Symbol.toStringTag], 'BroadcastChannel');
	assert.equal(Object.prototype.toString.call(bc), '[object BroadcastChannel]');
	assert.equal(ev[Symbol.toStringTag], 'MessageEvent');
	assert.equal(Object.prototype.toString.call(ev), '[object MessageEvent]');
	bc.close();
});
