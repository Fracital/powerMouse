import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnDomCore() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualDOMParser sets compatMode based on HTML doctype', async () => {
	const { VirtualDOMParser } = await loadMdnDomCore();
	const parser = new VirtualDOMParser();

	assert.equal(
		parser.parseFromString('<html><body></body></html>', 'text/html')
			.compatMode,
		'BackCompat',
	);
	assert.equal(
		parser.parseFromString(
			'<!DOCTYPE html><html><body></body></html>',
			'text/html',
		).compatMode,
		'CSS1Compat',
	);
	assert.equal(
		parser.parseFromString(
			'  <!-- lead -->\n<!doctype HTML><html><body></body></html>',
			'text/html',
		).compatMode,
		'CSS1Compat',
	);
	assert.equal(
		parser.parseFromString('<!doctype svg><html/>', 'text/html').compatMode,
		'BackCompat',
	);
});
