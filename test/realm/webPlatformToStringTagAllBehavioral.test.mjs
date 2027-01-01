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

test('VirtualFormData, VirtualURL, VirtualURLSearchParams, VirtualRequest, and VirtualResponse expose WebIDL Symbol.toStringTag', async () => {
	const {
		VirtualFormData,
		VirtualURL,
		VirtualURLSearchParams,
		VirtualRequest,
		VirtualResponse,
		VirtualHeaders,
		VirtualBlob,
		VirtualFile,
	} = await loadWebPlatform();

	const cases = [
		[new VirtualFormData(), 'FormData'],
		[new VirtualURL('https://example.com/'), 'URL'],
		[new VirtualURLSearchParams('a=1'), 'URLSearchParams'],
		[new VirtualRequest('https://example.com/'), 'Request'],
		[new VirtualResponse('ok'), 'Response'],
		[new VirtualHeaders(), 'Headers'],
		[new VirtualBlob([]), 'Blob'],
		[new VirtualFile(['x'], 'x.txt'), 'File'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
