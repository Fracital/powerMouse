import test from 'node:test';
import assert from 'node:assert/strict';

const { VirtualHTMLCanvasElement } = await import(
	'../../src/vdom/mdnCanvasGraphics.ts'
);

test('VirtualHTMLCanvasElement.getContext throws InvalidStateError after transferControlToOffscreen', () => {
	const canvas = new VirtualHTMLCanvasElement();
	const offscreen = canvas.transferControlToOffscreen();
	assert.equal(offscreen.width, 300);
	assert.equal(offscreen.height, 150);
	assert.throws(() => canvas.getContext('2d'), { name: 'InvalidStateError' });
	assert.throws(() => canvas.getContext('webgl'), {
		name: 'InvalidStateError',
	});
});
