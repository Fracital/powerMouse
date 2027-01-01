import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-tagname-svg-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('getElementsByTagName matches camelCase SVG elements in both camelCase and lowercase', async () => {
	const { mod, dir } = await loadModules();
	try {
		const doc = new mod.VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);
		body.innerHTML =
			'<svg><defs><linearGradient id="g"></linearGradient><clipPath id="c"></clipPath><foreignObject id="f"><div>ok</div></foreignObject></defs></svg>';

		assert.equal(doc.getElementsByTagName('linearGradient').length, 1);
		assert.equal(doc.getElementsByTagName('lineargradient').length, 1);
		assert.equal(doc.getElementsByTagName('clipPath').length, 1);
		assert.equal(doc.getElementsByTagName('clippath').length, 1);
		assert.equal(doc.getElementsByTagName('foreignObject').length, 1);
		assert.equal(doc.getElementsByTagName('foreignobject').length, 1);

		// Element-scoped query also matches.
		const svg = doc.getElementsByTagName('svg')[0];
		assert.equal(svg.getElementsByTagName('linearGradient').length, 1);
		assert.equal(svg.getElementsByTagName('foreignObject').length, 1);

		// Wildcard and HTML case-insensitive matching still work.
		assert.equal(doc.getElementsByTagName('DIV').length, 1);
		assert.ok(svg.getElementsByTagName('*').length >= 5);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
