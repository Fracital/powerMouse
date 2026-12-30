import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualDocument,
					VirtualMutationObserver,
				} from './src/vdom/VirtualDOM.ts';
				export {
					createHtmlElementForTag,
					VirtualHTMLSlotElement,
					VirtualHTMLFormElement,
					VirtualHTMLInputElement,
					VirtualHTMLSelectElement,
					VirtualHTMLOptionElement,
					VirtualHTMLTextAreaElement,
					VirtualHTMLVideoElement,
				} from './src/vdom/mdnHtmlElements.ts';
				export {
					VirtualIntersectionObserver,
					VirtualResizeObserver,
					VirtualPerformanceObserver,
					createVirtualPerformanceEntry,
				} from './src/vdom/mdnCssomObservers.ts';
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

test('slot assignedNodes falls back cleanly and returns matching slotted nodes', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const shadow = host.attachShadow({ mode: 'open' });

	const slot = createHtmlElementForTag(doc, 'slot');
	slot.setAttribute('name', 'header');
	const fallback = doc.createElement('span');
	fallback.textContent = 'fallback';
	slot.appendChild(fallback);
	shadow.appendChild(slot);

	assert.deepEqual(slot.assignedNodes(), []);
	assert.deepEqual(slot.assignedNodes({ flatten: true }), [fallback]);

	const slotted = doc.createElement('h1');
	slotted.setAttribute('slot', 'header');
	host.appendChild(slotted);
	assert.deepEqual(slot.assignedNodes(), [slotted]);
	assert.deepEqual(slot.assignedNodes({ flatten: true }), [slotted]);
});

test('form, input, select/option, textarea, and media elements enforce edge cases', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form');

	const input = createHtmlElementForTag(doc, 'input');
	input.setAttribute('name', 'email');
	input.setAttribute('type', 'email');
	input.setAttribute('required', '');
	form.appendChild(input);

	assert.equal(input.validity.valueMissing, true);
	assert.equal(input.validity.valid, false);
	assert.equal(form.checkValidity(), false);

	input.value = 'not-an-email';
	assert.equal(input.validity.valueMissing, false);
	assert.equal(input.validity.typeMismatch, true);

	input.value = 'user@example.com';
	assert.equal(input.validity.valid, true);
	assert.equal(form.checkValidity(), true);

	const select = createHtmlElementForTag(doc, 'select');
	const optA = createHtmlElementForTag(doc, 'option');
	optA.value = 'a';
	optA.textContent = 'A';
	const optB = createHtmlElementForTag(doc, 'option');
	optB.value = 'b';
	optB.textContent = 'B';
	select.appendChild(optA);
	select.appendChild(optB);

	assert.equal(select.selectedIndex, 0);
	assert.equal(select.value, 'a');
	select.selectedIndex = 1;
	assert.equal(select.value, 'b');
	select.selectedIndex = 99;
	assert.equal(select.selectedIndex, -1);
	assert.equal(select.value, '');

	const textarea = createHtmlElementForTag(doc, 'textarea');
	textarea.setAttribute('required', '');
	assert.equal(textarea.validity.valueMissing, true);
	textarea.value = 'hello';
	assert.equal(textarea.textLength, 5);
	assert.equal(textarea.validity.valid, true);

	const video = createHtmlElementForTag(doc, 'video');
	video.volume = 0.5;
	assert.equal(video.volume, 0.5);
	assert.throws(
		() => {
			video.volume = 2;
		},
		{ name: 'IndexSizeError' },
	);
	assert.throws(
		() => {
			video.volume = -0.1;
		},
		{ name: 'IndexSizeError' },
	);
});

test('IntersectionObserver, ResizeObserver, PerformanceObserver, and MutationObserver handle disconnect and re-entrancy', async () => {
	const {
		VirtualDocument,
		VirtualMutationObserver,
		VirtualIntersectionObserver,
		VirtualResizeObserver,
		VirtualPerformanceObserver,
		createVirtualPerformanceEntry,
	} = await loadModules();

	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	doc.appendChild(el);

	assert.throws(
		() => new VirtualIntersectionObserver(() => {}, { threshold: 2 }),
		{
			name: 'RangeError',
		},
	);
	const io = new VirtualIntersectionObserver(() => {});
	io.observe(el);
	io.unobserve(el);
	assert.deepEqual(io.takeRecords(), []);
	io.disconnect();

	const ro = new VirtualResizeObserver(() => {
		ro.disconnect();
	});
	ro.observe(el);
	ro.unobserve(el);
	ro.disconnect();

	const perfEntries = [];
	const po = new VirtualPerformanceObserver((list) => {
		perfEntries.push(...list.getEntries());
	});
	po.observe({ entryTypes: ['mark'] });
	const entry = createVirtualPerformanceEntry('boot', 'mark', 10, 0);
	assert.equal(entry.name, 'boot');
	assert.equal(entry.entryType, 'mark');
	assert.deepEqual(po.takeRecords(), []);
	po.disconnect();
	assert.deepEqual(perfEntries, []);

	const mo = new VirtualMutationObserver(() => {});
	mo.observe(el, { attributes: true, childList: true });
	el.setAttribute('data-a', '1');
	const recs = mo.takeRecords();
	assert.equal(recs.length, 1);
	assert.equal(recs[0].type, 'attributes');
	assert.deepEqual(mo.takeRecords(), []);
	mo.disconnect();
});
