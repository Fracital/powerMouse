import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualBlob,
					VirtualFile,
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

test('VirtualFormData multipart serialization includes text and File/Blob parts with valid boundary and byte length', async () => {
	const { VirtualBlob, VirtualFile, VirtualFormData, VirtualResponse } =
		await loadWebPlatform();

	const fd = new VirtualFormData();
	fd.append('greeting', 'hello \u00e9');
	fd.append(
		'upload',
		new VirtualFile(['file-data'], 'note.txt', { type: 'text/plain' }),
	);
	fd.append('raw', new VirtualBlob([new Uint8Array([1, 2, 3])]));

	const res = new VirtualResponse(fd);
	const contentType = res.headers.get('content-type') ?? '';
	const match = /^multipart\/form-data; boundary=([^\s;]+)$/.exec(contentType);
	assert.ok(match, `expected multipart boundary in ${contentType}`);
	const boundary = match[1];

	const rawBytes = await res.bytes();
	assert.ok(rawBytes.byteLength > 0);
	const bodyText = new TextDecoder().decode(rawBytes);

	assert.ok(bodyText.includes(`--${boundary}\r\n`));
	assert.ok(bodyText.includes(`--${boundary}--\r\n`));
	assert.ok(bodyText.includes('name="greeting"'));
	assert.ok(bodyText.includes('hello \u00e9'));
	assert.ok(bodyText.includes('name="upload"; filename="note.txt"'));
	assert.ok(bodyText.includes('Content-Type: text/plain'));
	assert.ok(bodyText.includes('file-data'));
	assert.ok(bodyText.includes('name="raw"'));
});
