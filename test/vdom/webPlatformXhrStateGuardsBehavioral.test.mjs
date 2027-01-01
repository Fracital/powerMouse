import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualXMLHttpRequest, VirtualResponse } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualXMLHttpRequest overrideMimeType works in UNSENT/OPENED and throws InvalidStateError in DONE (E209/E210)', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadModules();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () => new VirtualResponse('ok', { status: 200 }),
	});

	assert.doesNotThrow(() => xhr.overrideMimeType('text/plain'));
	xhr.open('GET', 'https://example.com/resource');
	assert.doesNotThrow(() => xhr.overrideMimeType('application/json'));

	await new Promise((resolve, reject) => {
		xhr.addEventListener('load', () => resolve());
		xhr.addEventListener('error', () => reject(new Error('unexpected error')));
		xhr.send();
	});

	assert.equal(xhr.readyState, 4);
	assert.throws(() => xhr.overrideMimeType('text/html'), {
		name: 'InvalidStateError',
	});
});

test('VirtualXMLHttpRequest setRequestHeader throws InvalidStateError after send (E206)', async () => {
	const { VirtualXMLHttpRequest, VirtualResponse } = await loadModules();
	const xhr = new VirtualXMLHttpRequest({
		transport: async () => new VirtualResponse('ok', { status: 200 }),
	});

	assert.throws(() => xhr.setRequestHeader('X-Early', '1'), {
		name: 'InvalidStateError',
	});

	xhr.open('GET', 'https://example.com/resource');
	assert.doesNotThrow(() => xhr.setRequestHeader('X-Before', '1'));

	const done = new Promise((resolve, reject) => {
		xhr.addEventListener('load', () => resolve());
		xhr.addEventListener('error', () => reject(new Error('unexpected error')));
	});
	xhr.send();

	assert.throws(() => xhr.setRequestHeader('X-After-Send', '1'), {
		name: 'InvalidStateError',
	});

	await done;
	assert.throws(() => xhr.setRequestHeader('X-When-Done', '1'), {
		name: 'InvalidStateError',
	});
});
