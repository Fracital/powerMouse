import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const entry = path.resolve('src/realm/mdnWebPlatform.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualFile preserves slash names, zero lastModified, lowercased type, and slice text', async () => {
	const { VirtualFile } = await loadWebPlatform();

	// E309: file name with path separator preserved verbatim
	const slashed = new VirtualFile(['hi'], 'a/b.txt');
	assert.equal(slashed.name, 'a/b.txt');
	assert.equal(slashed.size, 2);

	// E310: explicit lastModified: 0 must not fall back to Date.now()
	const epoch = new VirtualFile(['hi'], 'doc.txt', { lastModified: 0 });
	assert.equal(epoch.lastModified, 0);

	// E311: MIME type lowercased
	const typed = new VirtualFile(['hi'], 'doc.txt', {
		type: 'Application/JSON',
	});
	assert.equal(typed.type, 'application/json');

	// E308: slice returns expected substring while original remains intact
	assert.equal(await slashed.slice(0, 1).text(), 'h');
	assert.equal(await slashed.text(), 'hi');
});
