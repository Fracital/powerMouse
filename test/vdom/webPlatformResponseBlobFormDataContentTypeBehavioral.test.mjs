import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualBlob,
					VirtualFormData,
					VirtualResponse,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualResponse extracts default Content-Type for VirtualBlob and VirtualFormData bodies', async () => {
	const { VirtualBlob, VirtualFormData, VirtualResponse } =
		await loadWebPlatform();

	// VirtualBlob preserves its MIME type as default Content-Type.
	const blob = new VirtualBlob(['a,b\n1,2\n'], { type: 'text/csv' });
	const blobRes = new VirtualResponse(blob);
	assert.equal(blobRes.headers.get('content-type'), 'text/csv');
	assert.equal(await blobRes.text(), 'a,b\n1,2\n');

	// VirtualBlob with empty type omits Content-Type.
	const untypedBlobRes = new VirtualResponse(new VirtualBlob(['raw']));
	assert.equal(untypedBlobRes.headers.get('content-type'), null);

	// VirtualFormData defaults to multipart/form-data with a boundary.
	const fd = new VirtualFormData();
	fd.append('field', 'value');
	const fdRes = new VirtualResponse(fd);
	const fdType = fdRes.headers.get('content-type');
	assert.ok(fdType?.startsWith('multipart/form-data; boundary='));
	const fdBody = await fdRes.text();
	assert.ok(fdBody.includes('name="field"'));
	assert.ok(fdBody.includes('value'));

	// Explicit Content-Type header overrides the body default.
	const overrideRes = new VirtualResponse(blob, {
		headers: { 'content-type': 'application/octet-stream' },
	});
	assert.equal(
		overrideRes.headers.get('content-type'),
		'application/octet-stream',
	);
});
