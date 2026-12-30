import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseCssColor,
					VirtualCanvasGradient,
				} from './src/vdom/mdnCanvasGraphics.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('parseCssColor parses hex, rgb/rgba, named colors, and rejects invalid input', async () => {
	const { parseCssColor } = await loadModules();
	assert.deepEqual(parseCssColor('#f00'), { r: 255, g: 0, b: 0, a: 1 });
	assert.deepEqual(parseCssColor('#00ff00'), { r: 0, g: 255, b: 0, a: 1 });
	assert.deepEqual(parseCssColor('rgba(0, 0, 255, 0.5)'), {
		r: 0,
		g: 0,
		b: 255,
		a: 0.5,
	});
	assert.deepEqual(parseCssColor('transparent'), { r: 0, g: 0, b: 0, a: 0 });
	assert.equal(parseCssColor('not-a-color'), null);
});

test('VirtualCanvasGradient validates color stop offsets and samples stops', async () => {
	const { VirtualCanvasGradient } = await loadModules();
	const g = new VirtualCanvasGradient('linear', 0, 0, 100, 0);
	g.addColorStop(0, '#000000');
	g.addColorStop(1, '#ffffff');
	assert.throws(() => g.addColorStop(-0.1, '#000'), {
		name: 'IndexSizeError',
	});
	assert.throws(() => g.addColorStop(1.5, '#000'), { name: 'IndexSizeError' });
	assert.throws(() => g.addColorStop(0.5, 'bad-color'), {
		name: 'SyntaxError',
	});
});
