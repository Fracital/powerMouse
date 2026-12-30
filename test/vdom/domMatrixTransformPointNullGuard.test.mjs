import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCanvasGraphics() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnCanvasGraphics.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualDOMMatrixReadOnly.transformPoint treats null as default DOMPointInit', async () => {
	const mod = await loadCanvasGraphics();
	const m = new mod.VirtualDOMMatrix([1, 0, 0, 1, 5, 7]);
	const pt = m.transformPoint(null);
	assert.deepEqual([pt.x, pt.y, pt.z, pt.w], [5, 7, 0, 1]);
});
