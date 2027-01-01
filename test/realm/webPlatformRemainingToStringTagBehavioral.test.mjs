import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('remaining WebIDL classes in mdnWebPlatform expose Symbol.toStringTag', async () => {
	const {
		VirtualPerformance,
		VirtualHistory,
		VirtualScreen,
		VirtualScreenOrientation,
		VirtualStorageManager,
		VirtualClipboard,
		VirtualXMLHttpRequest,
		VirtualXMLHttpRequestUpload,
	} = await loadWebPlatform();

	const cases = [
		[new VirtualPerformance(), 'Performance'],
		[new VirtualHistory(), 'History'],
		[new VirtualScreen(), 'Screen'],
		[new VirtualScreenOrientation(), 'ScreenOrientation'],
		[new VirtualStorageManager(), 'StorageManager'],
		[new VirtualClipboard(), 'Clipboard'],
		[new VirtualXMLHttpRequest(), 'XMLHttpRequest'],
		[new VirtualXMLHttpRequestUpload(), 'XMLHttpRequestUpload'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
