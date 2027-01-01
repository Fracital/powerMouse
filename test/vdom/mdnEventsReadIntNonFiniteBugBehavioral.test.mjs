import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnEvents() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualUIEvent, VirtualMouseEvent } from './src/vdom/mdnEvents.ts';`,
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

test('VirtualUIEvent and VirtualMouseEvent normalize non-finite and -0 WebIDL integer fields to 0', async () => {
	const { VirtualUIEvent, VirtualMouseEvent } = await loadMdnEvents();

	const uiBad = new VirtualUIEvent('click', {
		detail: Number.NaN,
		which: Number.POSITIVE_INFINITY,
	});
	assert.equal(Object.is(uiBad.detail, 0), true);
	assert.equal(Object.is(uiBad.which, 0), true);

	const uiNegInf = new VirtualUIEvent('click', {
		detail: Number.NEGATIVE_INFINITY,
		which: -0,
	});
	assert.equal(Object.is(uiNegInf.detail, 0), true);
	assert.equal(Object.is(uiNegInf.which, 0), true);

	const uiFloat = new VirtualUIEvent('click', { detail: 3.9, which: -2.7 });
	assert.equal(uiFloat.detail, 3);
	assert.equal(uiFloat.which, -2);

	const mouseBad = new VirtualMouseEvent('mousedown', {
		button: Number.NaN,
		buttons: Number.POSITIVE_INFINITY,
		detail: Number.NEGATIVE_INFINITY,
		which: -0,
	});
	assert.equal(Object.is(mouseBad.button, 0), true);
	assert.equal(Object.is(mouseBad.buttons, 0), true);
	assert.equal(Object.is(mouseBad.detail, 0), true);
	assert.equal(Object.is(mouseBad.which, 0), true);

	const mouseValid = new VirtualMouseEvent('mouseup', {
		button: 2,
		buttons: 3,
		detail: 1,
		which: 3,
	});
	assert.equal(mouseValid.button, 2);
	assert.equal(mouseValid.buttons, 3);
	assert.equal(mouseValid.detail, 1);
	assert.equal(mouseValid.which, 3);
});
