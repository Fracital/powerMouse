import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';
import { VirtualDocument } from '../../dist/vdom.mjs';

test('SVGTextElement guards NaN and non-finite character indices', async () => {
	const out = await esbuild.build({
		entryPoints: ['src/vdom/mdnWebGlSvg.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
	);
	const doc = new VirtualDocument({ url: 'https://example.test/' });
	const el = new mod.VirtualSVGTextElement(doc, 1, 'text');
	el.getNumberOfChars = () => 5;
	assert.throws(() => el.getSubStringLength(NaN, 2), {
		name: 'IndexSizeError',
	});
	assert.throws(() => el.getSubStringLength(0, Infinity), {
		name: 'IndexSizeError',
	});
	assert.throws(() => el.getStartPositionOfChar(NaN), {
		name: 'IndexSizeError',
	});
	assert.throws(() => el.getStartPositionOfChar(Infinity), {
		name: 'IndexSizeError',
	});
	assert.throws(() => el.getRotationOfChar(NaN), {
		name: 'IndexSizeError',
	});
	assert.throws(() => el.getRotationOfChar(5), {
		name: 'IndexSizeError',
	});
	assert.ok(el.getSubStringLength(1, 2) > 0);
	assert.ok(Number.isFinite(el.getStartPositionOfChar(1).x));
	assert.ok(Number.isFinite(el.getRotationOfChar(1)));
});
