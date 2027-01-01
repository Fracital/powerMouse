import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('checkVisibility and _isHiddenInTree direct attrs fast path preserve exact visibility semantics', () => {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	doc.appendChild(html);
	html.appendChild(body);
	body.appendChild(parent);
	parent.appendChild(child);

	assert.equal(child.checkVisibility(), true);
	assert.equal(child._isHiddenInTree(), false);

	// hidden attribute vs until-found
	parent.setAttribute('hidden', '');
	assert.equal(child.checkVisibility(), false);
	assert.equal(child._isHiddenInTree(), true);
	parent.setAttribute('hidden', 'until-found');
	assert.equal(child.checkVisibility(), true);
	assert.equal(child._isHiddenInTree(), true);
	parent.removeAttribute('hidden');

	// dialog without open attribute (even with null attrs)
	const dlg = doc.createElement('dialog');
	body.appendChild(dlg);
	assert.equal(dlg.checkVisibility(), false);
	dlg.setAttribute('open', '');
	assert.equal(dlg.checkVisibility(), true);

	// popover closed vs open
	const pop = doc.createElement('div');
	pop.setAttribute('popover', 'auto');
	body.appendChild(pop);
	assert.equal(pop.checkVisibility(), false);
	pop._popoverOpen = true;
	assert.equal(pop.checkVisibility(), true);

	// Raw inline style checks (display, opacity, visibility, content-visibility)
	parent.setAttribute('style', 'display: none !important');
	assert.equal(child.checkVisibility(), false);
	parent.setAttribute('style', 'opacity: 0');
	assert.equal(child.checkVisibility(), true);
	assert.equal(child.checkVisibility({ checkOpacity: true }), false);
	parent.setAttribute('style', 'visibility: collapse');
	assert.equal(child.checkVisibility(), true);
	assert.equal(child.checkVisibility({ checkVisibilityCSS: true }), false);
	parent.setAttribute('style', 'content-visibility: auto');
	assert.equal(parent.checkVisibility({ contentVisibilityAuto: true }), true);
	assert.equal(child.checkVisibility({ contentVisibilityAuto: true }), false);
	parent.setAttribute('style', 'content-visibility: hidden');
	assert.equal(child.checkVisibility(), false);

	// Style proxy path (cur._style present)
	parent.removeAttribute('style');
	parent.style.setProperty('display', 'none');
	assert.equal(child.checkVisibility(), false);
	parent.style.setProperty('display', 'block');
	assert.equal(child.checkVisibility(), true);
});
