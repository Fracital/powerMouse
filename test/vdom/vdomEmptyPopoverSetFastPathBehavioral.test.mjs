import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, VirtualEvent } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('VirtualDOM uses shared read-only EMPTY_POPOVER_SET on pointerdown when popover stack is empty', () => {
	const src = fs.readFileSync(path.resolve('src/vdom/VirtualDOM.ts'), 'utf8');
	assert.ok(
		src.includes('const EMPTY_POPOVER_SET = new Set<VirtualElement>();'),
		'EMPTY_POPOVER_SET constant missing',
	);
	assert.equal(
		src.split('stack && stack.length > 0 ? new Set(stack) : EMPTY_POPOVER_SET')
			.length - 1,
		2,
		'expected both pointerdown sites to reuse EMPTY_POPOVER_SET',
	);
});

test('pointerdown followed by click preserves auto-popover light-dismiss behavior', () => {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	const trigger = doc.createElement('button');
	const pop = doc.createElement('div');
	pop.setAttribute('popover', 'auto');
	const outside = doc.createElement('div');
	body.appendChild(trigger);
	body.appendChild(pop);
	body.appendChild(outside);

	// Pointerdown with empty popover stack must not throw or corrupt state.
	outside.dispatchEvent(new VirtualEvent('pointerdown', { bubbles: true }));
	outside.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(pop.matches(':popover-open'), false);

	// Opening the popover after an empty pointerdown works and light-dismisses cleanly.
	pop.showPopover();
	assert.equal(pop.matches(':popover-open'), true);

	outside.dispatchEvent(new VirtualEvent('pointerdown', { bubbles: true }));
	outside.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(pop.matches(':popover-open'), false);
});
