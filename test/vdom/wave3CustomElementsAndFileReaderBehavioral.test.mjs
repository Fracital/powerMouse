import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadWave3() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualBlob } from './src/realm/mdnWebPlatform.ts';
				export {
					VirtualCustomElementRegistry,
					VirtualFileReader,
				} from './src/realm/mdnWave3Platform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualCustomElementRegistry validates names, duplicates, and whenDefined promises', async () => {
	const { VirtualDocument, VirtualCustomElementRegistry } = await loadWave3();
	const doc = new VirtualDocument('https://example.test/');
	const reg = new VirtualCustomElementRegistry(doc);

	class WidgetA {}
	class WidgetB {}
	class WidgetDup {}

	// All 9 invalid/reserved names throw SyntaxError.
	const badNames = [
		'div',
		'annotation-xml',
		'color-profile',
		'font-face',
		'font-face-src',
		'font-face-uri',
		'font-face-format',
		'font-face-name',
		'missing-glyph',
	];
	for (const name of badNames) {
		assert.throws(
			() => reg.define(name, class {}),
			(err) => err.name === 'SyntaxError',
			name,
		);
	}

	await assert.rejects(
		() => reg.whenDefined('bad'),
		(err) => err.name === 'SyntaxError',
	);

	// Pending whenDefined resolves when define() runs.
	let pendingResolved = null;
	const waitB = reg.whenDefined('my-b').then((ctor) => {
		pendingResolved = ctor;
	});

	reg.define('my-a', WidgetA);
	assert.equal(reg.get('my-a'), WidgetA);
	assert.equal(reg.getName(WidgetA), 'my-a');
	assert.equal(await reg.whenDefined('my-a'), WidgetA);

	// Duplicate name or duplicate constructor throws NotSupportedError.
	assert.throws(
		() => reg.define('my-a', WidgetDup),
		(err) => err.name === 'NotSupportedError',
	);
	assert.throws(
		() => reg.define('my-dup', WidgetA),
		(err) => err.name === 'NotSupportedError',
	);

	reg.define('my-b', WidgetB);
	await waitB;
	assert.equal(pendingResolved, WidgetB);
});

test('VirtualFileReader reads text, data URL, ArrayBuffer, rejects concurrent reads, and aborts cleanly', async () => {
	const { VirtualFileReader, VirtualBlob } = await loadWave3();
	const blob = new VirtualBlob(['hello'], { type: 'text/plain' });

	const rText = new VirtualFileReader();
	await new Promise((resolve, reject) => {
		rText.onload = resolve;
		rText.onerror = reject;
		rText.readAsText(blob);
	});
	assert.equal(rText.result, 'hello');
	assert.equal(rText.readyState, 2);

	const rUrl = new VirtualFileReader();
	await new Promise((resolve, reject) => {
		rUrl.onload = resolve;
		rUrl.onerror = reject;
		rUrl.readAsDataURL(blob);
	});
	assert.match(String(rUrl.result), /^data:text\/plain;base64,/);

	const rBuf = new VirtualFileReader();
	await new Promise((resolve, reject) => {
		rBuf.onload = resolve;
		rBuf.onerror = reject;
		rBuf.readAsArrayBuffer(blob);
	});
	assert.equal(new TextDecoder().decode(new Uint8Array(rBuf.result)), 'hello');

	// Concurrent read while LOADING throws InvalidStateError.
	const rBusy = new VirtualFileReader();
	let aborted = false;
	rBusy.onabort = () => {
		aborted = true;
	};
	rBusy.readAsText(blob);
	assert.equal(rBusy.readyState, 1);
	assert.throws(
		() => rBusy.readAsText(blob),
		(err) => err.name === 'InvalidStateError',
	);

	rBusy.abort();
	assert.equal(aborted, true);
	assert.equal(rBusy.readyState, 2);
});
