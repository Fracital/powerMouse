import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const bundlePath = `${outDir}mdn-html-elements-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/VirtualDOM.ts';
			export * from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const mod = await import(pathToFileURL(bundlePath).href);

const {
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualFileList,
	VirtualHTMLAnchorElement,
	VirtualHTMLAudioElement,
	VirtualHTMLButtonElement,
	VirtualHTMLDetailsElement,
	VirtualHTMLDialogElement,
	VirtualHTMLElement,
	VirtualHTMLFormElement,
	VirtualHTMLIFrameElement,
	VirtualHTMLImageElement,
	VirtualHTMLInputElement,
	VirtualHTMLLinkElement,
	VirtualHTMLMediaElement,
	VirtualHTMLOptionElement,
	VirtualHTMLScriptElement,
	VirtualHTMLSelectElement,
	VirtualHTMLSlotElement,
	VirtualHTMLStyleElement,
	VirtualHTMLTableElement,
	VirtualHTMLTemplateElement,
	VirtualHTMLTextAreaElement,
	VirtualHTMLVideoElement,
	VirtualSVGElement,
	createHtmlElementForTag,
	getActiveVirtualElement,
} = mod;

describe('createHtmlElementForTag factory', () => {
	test('maps standard HTML and SVG tags to their subclasses', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/app/' });

		assert.ok(
			createHtmlElementForTag(doc, 'a') instanceof VirtualHTMLAnchorElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'INPUT') instanceof VirtualHTMLInputElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'button') instanceof
				VirtualHTMLButtonElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'form') instanceof VirtualHTMLFormElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'img') instanceof VirtualHTMLImageElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'script') instanceof
				VirtualHTMLScriptElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'link') instanceof VirtualHTMLLinkElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'style') instanceof VirtualHTMLStyleElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'template') instanceof
				VirtualHTMLTemplateElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'iframe') instanceof
				VirtualHTMLIFrameElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'select') instanceof
				VirtualHTMLSelectElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'option') instanceof
				VirtualHTMLOptionElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'textarea') instanceof
				VirtualHTMLTextAreaElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'video') instanceof VirtualHTMLVideoElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'video') instanceof VirtualHTMLMediaElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'audio') instanceof VirtualHTMLAudioElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'table') instanceof VirtualHTMLTableElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'dialog') instanceof
				VirtualHTMLDialogElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'details') instanceof
				VirtualHTMLDetailsElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'slot') instanceof VirtualHTMLSlotElement,
		);
		assert.ok(createHtmlElementForTag(doc, 'svg') instanceof VirtualSVGElement);
		assert.ok(
			createHtmlElementForTag(doc, 'path') instanceof VirtualSVGElement,
		);
		assert.ok(
			createHtmlElementForTag(doc, 'div') instanceof VirtualHTMLElement,
		);
	});
});

describe('VirtualHTMLElement', () => {
	test('reflects core attributes, contentEditable inheritance, geometry, and focus', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const parent = createHtmlElementForTag(doc, 'div');
		const child = createHtmlElementForTag(doc, 'span');
		parent.appendChild(child);

		parent.title = 'greeting';
		parent.lang = 'en';
		parent.dir = 'rtl';
		parent.hidden = true;
		parent.accessKey = 'k';
		parent.nonce = 'abc123';
		assert.equal(parent.title, 'greeting');
		assert.equal(parent.lang, 'en');
		assert.equal(parent.dir, 'rtl');
		assert.equal(parent.hidden, true);
		assert.equal(parent.hasAttribute('hidden'), true);
		parent.hidden = false;
		assert.equal(parent.hasAttribute('hidden'), false);
		assert.equal(parent.accessKey, 'k');
		assert.equal(parent.nonce, 'abc123');

		assert.equal(parent.tabIndex, -1);
		parent.tabIndex = 2;
		assert.equal(parent.tabIndex, 2);

		assert.equal(parent.draggable, false);
		parent.draggable = true;
		assert.equal(parent.getAttribute('draggable'), 'true');
		assert.equal(parent.draggable, true);

		assert.equal(parent.contentEditable, 'inherit');
		assert.equal(child.isContentEditable, false);
		parent.contentEditable = 'true';
		assert.equal(parent.isContentEditable, true);
		assert.equal(child.isContentEditable, true);
		child.contentEditable = 'false';
		assert.equal(child.isContentEditable, false);
		assert.throws(() => {
			child.contentEditable = 'invalid-mode';
		});

		doc.setGeometryReader((id) =>
			id === parent.nodeId
				? { x: 12.4, y: 34.6, width: 100.2, height: 50.8 }
				: null,
		);
		assert.equal(parent.offsetLeft, 12);
		assert.equal(parent.offsetTop, 35);
		assert.equal(parent.offsetWidth, 100);
		assert.equal(parent.offsetHeight, 51);

		const events = [];
		parent.addEventListener('click', () => events.push('click'));
		parent.addEventListener('focus', () => events.push('focus'));
		parent.addEventListener('focusin', () => events.push('focusin'));
		parent.addEventListener('blur', () => events.push('blur'));
		parent.addEventListener('focusout', () => events.push('focusout'));

		parent.click();
		parent.focus();
		assert.equal(getActiveVirtualElement(doc), parent);
		parent.blur();
		assert.equal(getActiveVirtualElement(doc), null);
		assert.deepEqual(events, ['click', 'focus', 'focusin', 'blur', 'focusout']);

		parent.inert = true;
		parent.click();
		parent.focus();
		assert.equal(events.length, 5);
	});
});

describe('VirtualHTMLAnchorElement', () => {
	test('resolves URLs and reflects URL decomposition setters', () => {
		const doc = new VirtualDocument({
			url: 'https://example.com/docs/guide.html',
		});
		const a = createHtmlElementForTag(doc, 'a');

		a.href = './api/index.html?v=2#top';
		assert.equal(a.href, 'https://example.com/docs/api/index.html?v=2#top');
		assert.equal(
			a.toString(),
			'https://example.com/docs/api/index.html?v=2#top',
		);
		assert.equal(a.protocol, 'https:');
		assert.equal(a.host, 'example.com');
		assert.equal(a.hostname, 'example.com');
		assert.equal(a.port, '');
		assert.equal(a.pathname, '/docs/api/index.html');
		assert.equal(a.search, '?v=2');
		assert.equal(a.hash, '#top');
		assert.equal(a.origin, 'https://example.com');

		a.port = '8443';
		a.pathname = '/v3/ref';
		a.search = '?lang=en';
		a.hash = '#methods';
		assert.equal(a.host, 'example.com:8443');
		assert.equal(a.href, 'https://example.com:8443/v3/ref?lang=en#methods');

		a.target = '_blank';
		a.download = 'spec.pdf';
		a.referrerPolicy = 'no-referrer';
		a.type = 'application/pdf';
		a.text = 'Download Spec';
		a.relList.add('noopener', 'noreferrer');

		assert.equal(a.target, '_blank');
		assert.equal(a.download, 'spec.pdf');
		assert.equal(a.referrerPolicy, 'no-referrer');
		assert.equal(a.type, 'application/pdf');
		assert.equal(a.text, 'Download Spec');
		assert.equal(a.rel, 'noopener noreferrer');
		assert.equal(a.relList.contains('noopener'), true);
		assert.equal(a.tabIndex, 0);
		assert.equal(a.draggable, true);
	});
});

describe('Forms, inputs, buttons, and constraint validation', () => {
	test('tracks dirty value/checked state, radio groups, and form reset', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/signup' });
		const form = createHtmlElementForTag(doc, 'form');
		form.id = 'signup';
		form.action = '/submit';
		form.method = 'POST';
		form.enctype = 'multipart/form-data';
		doc.appendChild(form);

		assert.equal(form.action, 'https://example.com/submit');
		assert.equal(form.method, 'post');
		assert.equal(form.encoding, 'multipart/form-data');

		const text = createHtmlElementForTag(doc, 'input');
		text.name = 'username';
		text.defaultValue = 'alice';
		form.appendChild(text);

		const cb = createHtmlElementForTag(doc, 'input');
		cb.type = 'checkbox';
		cb.name = 'agree';
		cb.defaultChecked = true;
		form.appendChild(cb);

		const r1 = createHtmlElementForTag(doc, 'input');
		r1.type = 'radio';
		r1.name = 'plan';
		r1.value = 'free';
		r1.defaultChecked = true;
		form.appendChild(r1);

		const r2 = createHtmlElementForTag(doc, 'input');
		r2.type = 'radio';
		r2.name = 'plan';
		r2.value = 'pro';
		form.appendChild(r2);

		// External input associated via form="signup".
		const ext = createHtmlElementForTag(doc, 'input');
		ext.name = 'coupon';
		ext.setAttribute('form', 'signup');
		doc.appendChild(ext);

		assert.equal(text.form, form);
		assert.equal(ext.form, form);
		assert.equal(form.length, 5);

		text.value = 'bob';
		assert.equal(text.value, 'bob');
		assert.equal(text.defaultValue, 'alice');

		cb.click();
		assert.equal(cb.checked, false);

		r2.checked = true;
		assert.equal(r2.checked, true);
		assert.equal(r1.checked, false);

		form.reset();
		assert.equal(text.value, 'alice');
		assert.equal(cb.checked, true);
		assert.equal(r1.checked, true);
		assert.equal(r2.checked, false);
	});

	test('validates constraints and enforces requestSubmit gating', () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const form = createHtmlElementForTag(doc, 'form');
		doc.appendChild(form);

		const email = createHtmlElementForTag(doc, 'input');
		email.type = 'email';
		email.required = true;
		form.appendChild(email);

		const age = createHtmlElementForTag(doc, 'input');
		age.type = 'number';
		age.min = '18';
		age.max = '99';
		age.step = '2';
		form.appendChild(age);

		const code = createHtmlElementForTag(doc, 'input');
		code.pattern = '[A-Z]{3}';
		code.minLength = 3;
		code.maxLength = 3;
		form.appendChild(code);

		const submitBtn = createHtmlElementForTag(doc, 'button');
		assert.equal(submitBtn.type, 'submit');
		form.appendChild(submitBtn);

		let invalidEvents = 0;
		email.addEventListener('invalid', () => invalidEvents++);

		assert.equal(email.validity.valueMissing, true);
		assert.equal(email.validity.valid, false);
		assert.equal(form.checkValidity(), false);
		assert.equal(invalidEvents, 1);

		email.value = 'not-an-email';
		assert.equal(email.validity.valueMissing, false);
		assert.equal(email.validity.typeMismatch, true);

		email.value = 'user@example.com';
		assert.equal(email.validity.valid, true);

		age.value = '16';
		assert.equal(age.validity.rangeUnderflow, true);
		age.value = '100';
		assert.equal(age.validity.rangeOverflow, true);
		age.value = '19';
		assert.equal(age.validity.stepMismatch, true);
		age.value = '20';
		assert.equal(age.validity.valid, true);

		code.value = 'ab';
		assert.equal(code.validity.tooShort, true);
		assert.equal(code.validity.patternMismatch, true);
		code.value = 'ABCD';
		assert.equal(code.validity.tooLong, true);
		code.value = 'ABC';
		assert.equal(code.validity.valid, true);

		let submitted = 0;
		let receivedSubmitter = null;
		form.addEventListener('submit', (ev) => {
			submitted++;
			receivedSubmitter = ev.submitter;
		});

		submitBtn.click();
		assert.equal(submitted, 1);
		assert.equal(receivedSubmitter, submitBtn);

		// Custom validity blocks requestSubmit unless noValidate is set.
		email.setCustomValidity('Already registered');
		assert.equal(email.validity.customError, true);
		assert.equal(email.validationMessage, 'Already registered');
		form.requestSubmit(submitBtn);
		assert.equal(submitted, 1);

		form.noValidate = true;
		form.requestSubmit(submitBtn);
		assert.equal(submitted, 2);

		// Selection API and file list.
		code.setSelectionRange(1, 3, 'forward');
		assert.equal(code.selectionStart, 1);
		assert.equal(code.selectionEnd, 3);
		assert.equal(code.selectionDirection, 'forward');
		code.select();
		assert.equal(code.selectionStart, 0);
		assert.equal(code.selectionEnd, 3);

		const fileInput = createHtmlElementForTag(doc, 'input');
		fileInput.type = 'file';
		fileInput.multiple = true;
		fileInput.files = new VirtualFileList([
			{ name: 'a.txt', size: 10, type: 'text/plain', lastModified: 1 },
		]);
		assert.equal(fileInput.files.length, 1);
		assert.equal(fileInput.files.item(0).name, 'a.txt');
	});
});

describe('Select, Option, and TextArea', () => {
	test('manages options, selectedIndex, multiple selection, and textarea state', () => {
		const doc = new VirtualDocument();
		const form = createHtmlElementForTag(doc, 'form');
		const select = createHtmlElementForTag(doc, 'select');
		select.required = true;
		form.appendChild(select);

		const opt0 = createHtmlElementForTag(doc, 'option');
		opt0.value = '';
		opt0.text = 'Choose...';
		const opt1 = createHtmlElementForTag(doc, 'option');
		opt1.value = 'red';
		opt1.text = 'Red';
		const opt2 = createHtmlElementForTag(doc, 'option');
		opt2.text = 'Blue';
		opt2.id = 'opt-blue';

		select.add(opt0);
		select.add(opt1);
		select.add(opt2);

		assert.equal(select.type, 'select-one');
		assert.equal(select.length, 3);
		assert.equal(select.selectedIndex, 0);
		assert.equal(select.value, '');
		assert.equal(select.validity.valueMissing, true);
		assert.equal(opt2.value, 'Blue');
		assert.equal(opt2.index, 2);
		assert.equal(select.namedItem('opt-blue'), opt2);

		select.value = 'red';
		assert.equal(select.selectedIndex, 1);
		assert.equal(select.validity.valid, true);

		select.multiple = true;
		assert.equal(select.type, 'select-multiple');
		opt2.selected = true;
		assert.deepEqual(
			select.selectedOptions.map((o) => o.value),
			['red', 'Blue'],
		);

		select.remove(0);
		assert.equal(select.length, 2);

		const ta = createHtmlElementForTag(doc, 'textarea');
		ta.defaultValue = 'initial';
		ta.minLength = 5;
		form.appendChild(ta);
		assert.equal(ta.value, 'initial');
		assert.equal(ta.textLength, 7);
		ta.value = 'hi';
		assert.equal(ta.validity.tooShort, true);
		ta.setSelectionRange(0, 2, 'backward');
		assert.equal(ta.selectionStart, 0);
		assert.equal(ta.selectionEnd, 2);
		assert.equal(ta.selectionDirection, 'backward');

		form.reset();
		assert.equal(ta.value, 'initial');
	});
});

describe('Image, Script, Link, Style, Template, and IFrame', () => {
	test('handles image, script, link, style, template.content, and iframe sandbox', async () => {
		const doc = new VirtualDocument({ url: 'https://example.com/page/' });

		const img = createHtmlElementForTag(doc, 'img');
		assert.equal(img.complete, true);
		img.src = 'hero.png';
		img.alt = 'Hero';
		img.width = 640;
		img.height = 480;
		img.loading = 'lazy';
		img.decoding = 'async';
		img.crossOrigin = 'anonymous';
		assert.equal(img.src, 'https://example.com/page/hero.png');
		assert.equal(img.complete, false);
		assert.equal(img.width, 640);
		assert.equal(img.height, 480);
		assert.equal(img.loading, 'lazy');
		assert.equal(img.decoding, 'async');
		assert.equal(img.crossOrigin, 'anonymous');
		await img.decode();

		const script = createHtmlElementForTag(doc, 'script');
		assert.equal(script.async, true);
		script.async = false;
		assert.equal(script.async, false);
		script.type = 'module';
		script.text = 'export const x = 1;';
		assert.equal(script.text, 'export const x = 1;');
		assert.equal(VirtualHTMLScriptElement.supports('module'), true);
		assert.equal(VirtualHTMLScriptElement.supports('importmap'), true);
		assert.equal(VirtualHTMLScriptElement.supports('unknown'), false);

		const link = createHtmlElementForTag(doc, 'link');
		link.rel = 'stylesheet';
		assert.equal(link.sheet, null);
		link.href = '/app.css';
		assert.ok(link.sheet !== null);
		assert.equal(link.sheet.href, 'https://example.com/app.css');
		link.disabled = true;
		assert.equal(link.sheet.disabled, true);

		const style = createHtmlElementForTag(doc, 'style');
		style.media = 'screen';
		assert.ok(style.sheet !== null);
		assert.equal(style.sheet.media, 'screen');
		style.disabled = true;
		assert.equal(style.sheet.disabled, true);

		const tmpl = createHtmlElementForTag(doc, 'template');
		assert.ok(tmpl.content instanceof VirtualDocumentFragment);
		tmpl.innerHTML = '<p class="item">Hello</p>';
		assert.equal(tmpl.childNodes.length, 0);
		assert.equal(tmpl.content.childNodes.length, 1);
		assert.equal(tmpl.content.querySelector('.item').textContent, 'Hello');
		const clonedTmpl = tmpl.cloneNode(true);
		assert.equal(
			clonedTmpl.content.querySelector('.item').textContent,
			'Hello',
		);

		const iframe = createHtmlElementForTag(doc, 'iframe');
		iframe.src = '/embed';
		iframe.srcdoc = '<p>embedded</p>';
		iframe.sandbox.add('allow-scripts', 'allow-same-origin');
		assert.equal(iframe.src, 'https://example.com/embed');
		assert.equal(iframe.sandbox.contains('allow-scripts'), true);
		assert.equal(iframe.sandbox.supports('allow-forms'), true);
		assert.equal(iframe.sandbox.supports('allow-everything'), false);
	});
});

describe('Media elements (Video & Audio)', () => {
	test('manages playback state, volume clamping, events, and canPlayType', async () => {
		const doc = new VirtualDocument({ url: 'https://example.com/' });
		const video = createHtmlElementForTag(doc, 'video');
		const audio = createHtmlElementForTag(doc, 'audio');

		video.src = '/clip.mp4';
		video.poster = '/thumb.jpg';
		video.width = 1280;
		video.height = 720;
		video.loop = true;
		video.autoplay = true;
		video.preload = 'metadata';

		assert.equal(video.paused, true);
		assert.equal(video.readyState, VirtualHTMLMediaElement.HAVE_NOTHING);
		assert.ok(Number.isNaN(video.duration));
		assert.equal(video.poster, 'https://example.com/thumb.jpg');

		const events = [];
		video.addEventListener('play', () => events.push('play'));
		video.addEventListener('pause', () => events.push('pause'));
		video.addEventListener('volumechange', () => events.push('volumechange'));

		await video.play();
		assert.equal(video.paused, false);
		video.currentTime = 12.5;
		assert.equal(video.currentTime, 12.5);
		video.volume = 0.5;
		video.muted = true;
		video.pause();
		assert.equal(video.paused, true);
		assert.deepEqual(events, ['play', 'volumechange', 'volumechange', 'pause']);

		assert.throws(
			() => {
				video.volume = 1.5;
			},
			{ name: 'IndexSizeError' },
		);
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => {
				video.currentTime = bad;
			}, TypeError);
			assert.throws(() => {
				video.volume = bad;
			}, TypeError);
			assert.throws(() => {
				video.playbackRate = bad;
			}, TypeError);
			assert.throws(() => {
				video.defaultPlaybackRate = bad;
			}, TypeError);
		}

		video.load();
		assert.equal(video.currentTime, 0);
		assert.equal(video.paused, true);

		assert.equal(
			video.canPlayType('video/mp4; codecs="avc1.42E01E"'),
			'probably',
		);
		assert.equal(video.canPlayType('video/webm'), 'maybe');
		assert.equal(video.canPlayType('application/octet-stream'), '');
		assert.equal(audio.canPlayType('video/mp4'), '');
		assert.equal(audio.canPlayType('audio/mpeg'), 'probably');
	});
});

describe('Table, Dialog, Details, Slot, and SVG', () => {
	test('table section and row helpers maintain spec ordering', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');

		const cap = table.createCaption();
		cap.textContent = 'Stats';
		const thead = table.createTHead();
		const headRow = createHtmlElementForTag(doc, 'tr');
		thead.appendChild(headRow);
		const tfoot = table.createTFoot();
		const footRow = createHtmlElementForTag(doc, 'tr');
		tfoot.appendChild(footRow);

		const bodyRow = table.insertRow(1);
		assert.equal(table.caption, cap);
		assert.equal(table.tHead, thead);
		assert.equal(table.tFoot, tfoot);
		assert.deepEqual(table.rows, [headRow, bodyRow, footRow]);

		table.deleteRow(1);
		assert.deepEqual(table.rows, [headRow, footRow]);

		let coercions = 0;
		const badIdx = {
			valueOf() {
				coercions++;
				return 99;
			},
		};
		assert.throws(() => table.insertRow(badIdx), { name: 'IndexSizeError' });
		assert.throws(() => table.deleteRow(badIdx), { name: 'IndexSizeError' });
		assert.equal(coercions, 2);
	});

	test('dialog show, showModal, close, and returnValue', () => {
		const doc = new VirtualDocument();
		const dialog = createHtmlElementForTag(doc, 'dialog');

		let closeEvents = 0;
		dialog.addEventListener('close', () => closeEvents++);

		assert.equal(dialog.open, false);
		dialog.show();
		assert.equal(dialog.open, true);
		assert.throws(() => {
			dialog.showModal();
		});

		dialog.close('ok');
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'ok');
		assert.equal(closeEvents, 1);

		dialog.showModal();
		assert.equal(dialog.open, true);
		dialog.close('confirmed');
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'confirmed');
		assert.equal(closeEvents, 2);
	});

	test('details dispatches toggle event when open changes', () => {
		const doc = new VirtualDocument();
		const details = createHtmlElementForTag(doc, 'details');
		let toggles = 0;
		details.addEventListener('toggle', () => toggles++);

		details.open = true;
		details.open = true;
		details.open = false;
		assert.equal(toggles, 2);
	});

	test('slot resolves named, default, manual, and flattened fallback nodes', () => {
		const doc = new VirtualDocument();
		const host = createHtmlElementForTag(doc, 'div');

		const headerSlot = createHtmlElementForTag(doc, 'slot');
		headerSlot.name = 'header';
		const fallback = createHtmlElementForTag(doc, 'span');
		fallback.textContent = 'Default Header';
		headerSlot.appendChild(fallback);

		const defaultSlot = createHtmlElementForTag(doc, 'slot');
		const titleEl = createHtmlElementForTag(doc, 'h1');
		titleEl.setAttribute('slot', 'header');
		const bodyEl = createHtmlElementForTag(doc, 'p');

		host.appendChild(headerSlot);
		host.appendChild(defaultSlot);
		host.appendChild(titleEl);
		host.appendChild(bodyEl);

		assert.deepEqual(headerSlot.assignedElements(), [titleEl]);
		assert.deepEqual(defaultSlot.assignedElements(), [bodyEl]);

		// Remove slotted element to verify flattened fallback.
		host.removeChild(titleEl);
		assert.deepEqual(headerSlot.assignedElements(), []);
		assert.deepEqual(headerSlot.assignedElements({ flatten: true }), [
			fallback,
		]);

		// Manual assignment overrides automatic matching.
		const manualEl = createHtmlElementForTag(doc, 'em');
		headerSlot.assign(manualEl);
		assert.deepEqual(headerSlot.assignedNodes(), [manualEl]);
	});

	test('SVGElement tracks ownerSVGElement and focus', () => {
		const doc = new VirtualDocument();
		const svg = createHtmlElementForTag(doc, 'svg');
		const group = createHtmlElementForTag(doc, 'g');
		const path = createHtmlElementForTag(doc, 'path');
		svg.appendChild(group);
		group.appendChild(path);

		assert.equal(svg.ownerSVGElement, null);
		assert.equal(path.ownerSVGElement, svg);
		assert.equal(path.viewportElement, svg);

		path.focus();
		assert.equal(getActiveVirtualElement(doc), path);
		path.blur();
		assert.equal(getActiveVirtualElement(doc), null);
	});

	test('HTMLInputElement.valueAsNumber coerces input via Number()', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');
		input.type = 'number';
		input.valueAsNumber = '42';
		assert.equal(input.value, '42');
		input.valueAsNumber = Number.POSITIVE_INFINITY;
		assert.equal(input.value, '');
		input.valueAsNumber = 'bad';
		assert.equal(input.value, '');
	});
});
