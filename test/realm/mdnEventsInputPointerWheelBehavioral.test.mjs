import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualFocusEvent,
					VirtualInputEvent,
					VirtualWheelEvent,
					VirtualPointerEvent,
				} from './src/vdom/mdnEvents.ts';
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

test('mdnEvents Focus, Input, Wheel, and Pointer event subclasses initialize fields accurately', async () => {
	const {
		VirtualFocusEvent,
		VirtualInputEvent,
		VirtualWheelEvent,
		VirtualPointerEvent,
	} = await loadModules();

	const fe = new VirtualFocusEvent('blur', { relatedTarget: null });
	assert.equal(fe.type, 'blur');
	assert.equal(fe.relatedTarget, null);

	const ie = new VirtualInputEvent('input', {
		data: 'a',
		inputType: 'insertText',
		isComposing: false,
	});
	assert.equal(ie.data, 'a');
	assert.equal(ie.inputType, 'insertText');
	assert.equal(ie.isComposing, false);

	const we = new VirtualWheelEvent('wheel', { deltaY: 120, deltaMode: 0 });
	assert.equal(we.deltaY, 120);
	assert.equal(we.deltaMode, 0);

	const pe = new VirtualPointerEvent('pointerdown', {
		pointerId: 7,
		pointerType: 'touch',
		isPrimary: true,
	});
	assert.equal(pe.pointerId, 7);
	assert.equal(pe.pointerType, 'touch');
	assert.equal(pe.isPrimary, true);
});
