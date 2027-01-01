import assert from 'node:assert/strict';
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
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

function makeDocWithBody() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

test('focus: ignores detached elements and fires no focus events', () => {
	const { doc, body } = makeDocWithBody();
	const detached = doc.createElement('input');
	const events = [];
	detached.addEventListener('focus', () => events.push('focus'));
	detached.addEventListener('focusin', () => events.push('focusin'));

	detached.focus();
	assert.equal(doc.activeElement, body);
	assert.equal(detached.matches(':focus'), false);
	assert.deepEqual(events, []);
});

test('focus: ignores disabled controls and elements inside a disabled fieldset', () => {
	const { doc, body } = makeDocWithBody();
	const active = doc.createElement('input');
	body.appendChild(active);
	active.focus();
	assert.equal(doc.activeElement, active);

	const disabledInput = doc.createElement('input');
	disabledInput.setAttribute('disabled', '');
	body.appendChild(disabledInput);
	const events = [];
	disabledInput.addEventListener('focus', () => events.push('focus'));
	disabledInput.addEventListener('focusin', () => events.push('focusin'));

	disabledInput.focus();
	assert.equal(doc.activeElement, active);
	assert.equal(disabledInput.matches(':focus'), false);
	assert.deepEqual(events, []);

	const fieldset = doc.createElement('fieldset');
	fieldset.setAttribute('disabled', '');
	const legend = doc.createElement('legend');
	const legendInput = doc.createElement('input');
	legend.appendChild(legendInput);
	const fsInput = doc.createElement('input');
	fieldset.appendChild(legend);
	fieldset.appendChild(fsInput);
	body.appendChild(fieldset);

	fsInput.focus();
	assert.equal(doc.activeElement, active);
	assert.equal(fsInput.matches(':focus'), false);

	// Descendant of a disabled fieldset's first <legend> remains focusable.
	legendInput.focus();
	assert.equal(doc.activeElement, legendInput);
	assert.equal(legendInput.matches(':focus'), true);
});

test('focus: focuses connected enabled elements normally', () => {
	const { doc, body } = makeDocWithBody();
	const first = doc.createElement('input');
	const second = doc.createElement('button');
	body.appendChild(first);
	body.appendChild(second);

	const log = [];
	first.addEventListener('blur', () => log.push('first:blur'));
	second.addEventListener('focus', () => log.push('second:focus'));

	first.focus();
	assert.equal(doc.activeElement, first);
	assert.equal(first.matches(':focus'), true);

	second.focus();
	assert.equal(doc.activeElement, second);
	assert.equal(second.matches(':focus'), true);
	assert.deepEqual(log, ['first:blur', 'second:focus']);
});
