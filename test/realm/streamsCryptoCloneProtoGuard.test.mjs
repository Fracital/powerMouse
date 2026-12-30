import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualMessageChannel preserves own __proto__ data property without mutating prototype', async () => {
	const { VirtualMessageChannel } = await loadModule();
	const channel = new VirtualMessageChannel();
	const received = new Promise((resolve) => {
		channel.port2.onmessage = (ev) => resolve(ev.data);
	});

	const payload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
	channel.port1.postMessage(payload);
	const out = await received;

	assert.equal(Object.getPrototypeOf(out), Object.prototype);
	assert.equal(out.polluted, undefined);
	assert.equal(out.ok, 1);
	assert.equal(Object.prototype.hasOwnProperty.call(out, '__proto__'), true);
	assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__').value, {
		polluted: true,
	});
	assert.equal({}.polluted, undefined);
});
