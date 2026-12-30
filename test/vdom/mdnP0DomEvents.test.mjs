import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}mdn-p0-dom-events.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualElement,
				VirtualEvent,
				VirtualEventTarget,
				VirtualText,
				VirtualComment,
				VirtualDocumentFragment,
				parseHTMLDocument,
			} from './src/vdom/VirtualDOM.ts';
			export * from './src/vdom/mdnDomCore.ts';
			export * from './src/vdom/mdnEvents.ts';
			export { VirtualHTMLStyleElement } from './src/vdom/mdnHtmlElements.ts';
			export { installWorkerDomGlobals } from './src/vdom/WorkerDomBridge.ts';
			export { ScopedStyleEngine } from './src/vdom/ScopedCSS.ts';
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

const api = await import(pathToFileURL(bundlePath).href);

const {
	VirtualDocument,
	VirtualEvent,
	VirtualEventTarget,
	VirtualDOMException,
	VirtualDOMRectReadOnly,
	VirtualDOMRect,
	VirtualNodeList,
	VirtualHTMLCollection,
	VirtualAttr,
	VirtualNamedNodeMap,
	VirtualShadowRoot,
	VirtualRange,
	VirtualDOMParser,
	VirtualXMLSerializer,
	VirtualAbortController,
	VirtualAbortSignal,
	VirtualNodeFilter,
	VirtualTreeWalker,
	VirtualUIEvent,
	VirtualMouseEvent,
	VirtualKeyboardEvent,
	VirtualInputEvent,
	VirtualFocusEvent,
	VirtualPointerEvent,
	VirtualWheelEvent,
	VirtualMessageEvent,
	VirtualErrorEvent,
	VirtualPromiseRejectionEvent,
	VirtualCloseEvent,
	VirtualProgressEvent,
	VirtualStorageEvent,
	VirtualHashChangeEvent,
	VirtualPopStateEvent,
	VirtualSubmitEvent,
} = api;

describe('P0-DOM-Core: VirtualDOMException', () => {
	test('defaults, name-to-code mapping, and legacy constants', () => {
		const def = new VirtualDOMException();
		assert.ok(def instanceof Error);
		assert.ok(def instanceof VirtualDOMException);
		assert.equal(def.name, 'Error');
		assert.equal(def.message, '');
		assert.equal(def.code, 0);

		const abortErr = new VirtualDOMException('aborted', 'AbortError');
		assert.equal(abortErr.name, 'AbortError');
		assert.equal(abortErr.message, 'aborted');
		assert.equal(abortErr.code, VirtualDOMException.ABORT_ERR);
		assert.equal(abortErr.code, 20);
		assert.equal(abortErr.ABORT_ERR, 20);

		assert.equal(VirtualDOMException.INDEX_SIZE_ERR, 1);
		assert.equal(VirtualDOMException.HIERARCHY_REQUEST_ERR, 3);
		assert.equal(VirtualDOMException.WRONG_DOCUMENT_ERR, 4);
		assert.equal(VirtualDOMException.INVALID_CHARACTER_ERR, 5);
		assert.equal(VirtualDOMException.NOT_FOUND_ERR, 8);
		assert.equal(VirtualDOMException.NOT_SUPPORTED_ERR, 9);
		assert.equal(VirtualDOMException.INUSE_ATTRIBUTE_ERR, 10);
		assert.equal(VirtualDOMException.INVALID_STATE_ERR, 11);
		assert.equal(VirtualDOMException.SYNTAX_ERR, 12);
		assert.equal(VirtualDOMException.TIMEOUT_ERR, 23);
		assert.equal(VirtualDOMException.INVALID_NODE_TYPE_ERR, 24);
		assert.equal(VirtualDOMException.DATA_CLONE_ERR, 25);
	});
});

describe('P0-DOM-Core: VirtualDOMRectReadOnly & VirtualDOMRect', () => {
	test('positive and negative dimensions, fromRect, toJSON, and mutability', () => {
		const ro = new VirtualDOMRectReadOnly(10, 20, 100, 50);
		assert.equal(ro.x, 10);
		assert.equal(ro.y, 20);
		assert.equal(ro.width, 100);
		assert.equal(ro.height, 50);
		assert.equal(ro.left, 10);
		assert.equal(ro.top, 20);
		assert.equal(ro.right, 110);
		assert.equal(ro.bottom, 70);
		assert.deepEqual(ro.toJSON(), {
			x: 10,
			y: 20,
			width: 100,
			height: 50,
			top: 20,
			right: 110,
			bottom: 70,
			left: 10,
		});

		const neg = VirtualDOMRectReadOnly.fromRect({
			x: 50,
			y: 40,
			width: -20,
			height: -10,
		});
		assert.equal(neg.left, 30);
		assert.equal(neg.right, 50);
		assert.equal(neg.top, 30);
		assert.equal(neg.bottom, 40);

		const rect = VirtualDOMRect.fromRect({
			x: 5,
			y: 10,
			width: 30,
			height: 40,
		});
		assert.ok(rect instanceof VirtualDOMRect);
		assert.ok(rect instanceof VirtualDOMRectReadOnly);
		rect.x = 15;
		rect.y = 25;
		rect.width = 60;
		rect.height = 80;
		assert.equal(rect.left, 15);
		assert.equal(rect.top, 25);
		assert.equal(rect.right, 75);
		assert.equal(rect.bottom, 105);
	});
});

describe('P0-DOM-Core: VirtualNodeList & VirtualHTMLCollection', () => {
	test('VirtualNodeList indexing, item, iterators, and forEach', () => {
		const doc = new VirtualDocument();
		const a = doc.createElement('div');
		const b = doc.createElement('span');
		const backing = [a, b];
		const list = new VirtualNodeList(() => backing);

		assert.equal(list.length, 2);
		assert.equal(list.item(0), a);
		assert.equal(list.item(1), b);
		assert.equal(list.item(2), null);
		assert.equal(list.item(-1), null);
		assert.equal(list[0], a);
		assert.equal(list[1], b);
		assert.deepEqual(Array.from(list.keys()), [0, 1]);
		assert.deepEqual(Array.from(list.values()), [a, b]);
		assert.deepEqual(Array.from(list.entries()), [
			[0, a],
			[1, b],
		]);
		assert.deepEqual([...list], [a, b]);

		const seen = [];
		list.forEach((node, idx, parent) => {
			seen.push([idx, node.localName, parent === list]);
		});
		assert.deepEqual(seen, [
			[0, 'div', true],
			[1, 'span', true],
		]);

		// Live update check.
		const c = doc.createElement('p');
		backing.push(c);
		assert.equal(list.length, 3);
		assert.equal(list.item(2), c);
	});

	test('VirtualHTMLCollection item, namedItem, and iteration', () => {
		const doc = new VirtualDocument();
		const first = doc.createElement('input');
		first.setAttribute('id', 'email-field');
		const second = doc.createElement('input');
		second.setAttribute('name', 'username');

		const col = new VirtualHTMLCollection([first, second]);
		assert.equal(col.length, 2);
		assert.equal(col.item(0), first);
		assert.equal(col.item(1), second);
		assert.equal(col.item(9), null);
		assert.equal(col.namedItem('email-field'), first);
		assert.equal(col.namedItem('username'), second);
		assert.equal(col.namedItem('missing'), null);
		assert.equal(col.namedItem(''), null);
		assert.equal(col['email-field'], first);
		assert.deepEqual([...col], [first, second]);
	});
});

describe('P0-DOM-Core: VirtualAttr & VirtualNamedNodeMap', () => {
	test('VirtualAttr properties and live sync with VirtualElement', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('a');
		el.setAttribute('href', 'https://example.com');
		el.setAttribute('data-id', '42');

		const map = new VirtualNamedNodeMap(el);
		assert.equal(map.length, 2);
		const hrefAttr = map.getNamedItem('href');
		assert.ok(hrefAttr instanceof VirtualAttr);
		assert.equal(hrefAttr.name, 'href');
		assert.equal(hrefAttr.localName, 'href');
		assert.equal(hrefAttr.value, 'https://example.com');
		assert.equal(hrefAttr.ownerElement, el);
		assert.equal(hrefAttr.specified, true);

		hrefAttr.value = 'https://example.org';
		assert.equal(el.getAttribute('href'), 'https://example.org');

		const titleAttr = new VirtualAttr('title', 'Home');
		assert.equal(titleAttr.ownerElement, null);
		const replaced = map.setNamedItem(titleAttr);
		assert.equal(replaced, null);
		assert.equal(titleAttr.ownerElement, el);
		assert.equal(el.getAttribute('title'), 'Home');
		assert.equal(map.length, 3);
		assert.equal(map.item(2), titleAttr);

		// Replacing an existing attribute detaches the old one.
		const newTitle = new VirtualAttr('title', 'Updated');
		const oldTitle = map.setNamedItem(newTitle);
		assert.equal(oldTitle, titleAttr);
		assert.equal(oldTitle.ownerElement, null);
		assert.equal(el.getAttribute('title'), 'Updated');

		// Setting an attribute already owned by another element throws InUseAttributeError.
		const other = doc.createElement('div');
		const otherMap = new VirtualNamedNodeMap(other);
		assert.throws(
			() => otherMap.setNamedItem(newTitle),
			(err) =>
				err instanceof VirtualDOMException &&
				err.name === 'InUseAttributeError',
		);

		// Removing an attribute detaches it and removes it from the element.
		const removed = map.removeNamedItem('data-id');
		assert.equal(removed.value, '42');
		assert.equal(removed.ownerElement, null);
		assert.equal(el.hasAttribute('data-id'), false);

		assert.throws(
			() => map.removeNamedItem('nonexistent'),
			(err) =>
				err instanceof VirtualDOMException && err.name === 'NotFoundError',
		);
	});
});

describe('P0-DOM-Core: VirtualShadowRoot', () => {
	test('mode, options, innerHTML, getElementById, querySelector, querySelectorAll', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('my-widget');
		const shadow = new VirtualShadowRoot(host, {
			mode: 'open',
			delegatesFocus: true,
			slotAssignment: 'manual',
		});

		assert.equal(shadow.mode, 'open');
		assert.equal(shadow.delegatesFocus, true);
		assert.equal(shadow.slotAssignment, 'manual');
		assert.equal(shadow.host, host);
		assert.equal(shadow.activeElement, null);
		assert.deepEqual(shadow.adoptedStyleSheets, []);

		shadow.innerHTML =
			'<div id="root"><span class="item">one</span><span class="item">two</span></div>';
		assert.equal(
			shadow.innerHTML,
			'<div id="root"><span class="item">one</span><span class="item">two</span></div>',
		);
		assert.equal(shadow.getHTML(), shadow.innerHTML);

		const rootEl = shadow.getElementById('root');
		assert.ok(rootEl);
		assert.equal(rootEl.localName, 'div');
		assert.equal(shadow.getElementById('missing'), null);

		const firstItem = shadow.querySelector('.item');
		assert.ok(firstItem);
		assert.equal(firstItem.textContent, 'one');
		const items = shadow.querySelectorAll('.item');
		assert.equal(items.length, 2);

		shadow.activeElement = firstItem;
		assert.equal(shadow.activeElement, firstItem);

		assert.throws(
			() => new VirtualShadowRoot(host, { mode: 'invalid' }),
			TypeError,
		);
	});
});

describe('P0-DOM-Core: VirtualRange', () => {
	test('boundary points, selection, comparison, and toString', () => {
		const doc = new VirtualDocument();
		const p = doc.createElement('p');
		const t1 = doc.createTextNode('Hello ');
		const b = doc.createElement('b');
		b.appendChild(doc.createTextNode('bold'));
		const t2 = doc.createTextNode(' world');
		p.appendChild(t1);
		p.appendChild(b);
		p.appendChild(t2);
		doc.appendChild(p);

		const range = new VirtualRange(doc);
		assert.equal(range.collapsed, true);
		range.setStart(t1, 2);
		range.setEnd(t2, 4);
		assert.equal(range.collapsed, false);
		assert.equal(range.startContainer, t1);
		assert.equal(range.startOffset, 2);
		assert.equal(range.endContainer, t2);
		assert.equal(range.endOffset, 4);
		assert.equal(range.commonAncestorContainer, p);
		assert.equal(range.toString(), 'llo bold wor');

		assert.equal(range.isPointInRange(b, 0), true);
		assert.equal(range.comparePoint(t1, 0), -1);
		assert.equal(range.comparePoint(t2, 5), 1);
		assert.equal(range.intersectsNode(b), true);

		const range2 = range.cloneRange();
		assert.equal(
			range.compareBoundaryPoints(VirtualRange.START_TO_START, range2),
			0,
		);
		range2.selectNode(b);
		assert.equal(range2.toString(), 'bold');
		assert.equal(
			range.compareBoundaryPoints(VirtualRange.START_TO_START, range2),
			-1,
		);

		range2.selectNodeContents(p);
		assert.equal(range2.toString(), 'Hello bold world');

		range2.setStartBefore(b);
		range2.setEndAfter(b);
		assert.equal(range2.toString(), 'bold');

		range2.collapse(true);
		assert.equal(range2.collapsed, true);
		range2.detach();

		assert.throws(
			() => range.setStart(t1, 99),
			(err) =>
				err instanceof VirtualDOMException && err.name === 'IndexSizeError',
		);
	});

	test('cloneContents, extractContents, deleteContents, insertNode, surroundContents, rects', () => {
		const doc = new VirtualDocument();
		doc.setGeometryReader(() => ({ x: 10, y: 20, width: 100, height: 30 }));
		const div = doc.createElement('div');
		const text = doc.createTextNode('abcdef');
		div.appendChild(text);
		doc.appendChild(div);

		const r = new VirtualRange(doc);
		r.setStart(text, 1);
		r.setEnd(text, 4);

		// cloneContents leaves original intact.
		const cloned = r.cloneContents();
		assert.equal(cloned.textContent, 'bcd');
		assert.equal(text.data, 'abcdef');

		// Bounding & client rects.
		const bbox = r.getBoundingClientRect();
		assert.ok(bbox instanceof VirtualDOMRect);
		assert.equal(bbox.x, 10);
		assert.equal(bbox.width, 100);
		assert.ok(r.getClientRects().length >= 1);

		// surroundContents wraps selection in a new element.
		const mark = doc.createElement('mark');
		r.surroundContents(mark);
		assert.equal(div.innerHTML, 'a<mark>bcd</mark>ef');

		// insertNode at collapsed range inside text.
		const r2 = new VirtualRange(doc);
		r2.setStart(div.firstChild, 1);
		r2.collapse(true);
		const br = doc.createElement('br');
		r2.insertNode(br);
		assert.equal(div.querySelector('br'), br);

		// extractContents & deleteContents.
		const r3 = new VirtualRange(doc);
		r3.selectNode(mark);
		const extracted = r3.extractContents();
		assert.equal(extracted.textContent, 'bcd');
		assert.equal(div.querySelector('mark'), null);

		const r4 = new VirtualRange(doc);
		r4.selectNodeContents(div);
		r4.deleteContents();
		assert.equal(div.childNodes.length, 0);
	});
});

describe('P0-DOM-Core: VirtualDOMParser & VirtualXMLSerializer', () => {
	test('parseFromString for HTML, XML, SVG, malformed XML, and serializeToString', () => {
		const parser = new VirtualDOMParser();
		const serializer = new VirtualXMLSerializer();

		const htmlDoc = parser.parseFromString(
			'<html><body><p id="p1">Hi &amp; bye</p></body></html>',
			'text/html',
		);
		assert.equal(htmlDoc.getElementById('p1')?.textContent, 'Hi & bye');

		const xmlDoc = parser.parseFromString(
			'<?xml version="1.0"?><root attr="1"><item>hello</item><empty/><!--note--><raw><![CDATA[<tag>]]></raw></root>',
			'application/xml',
		);
		assert.equal(xmlDoc.documentElement?.localName, 'root');
		assert.equal(xmlDoc.documentElement?.getAttribute('attr'), '1');
		assert.equal(xmlDoc.querySelector('item')?.textContent, 'hello');
		assert.equal(xmlDoc.querySelector('raw')?.textContent, '<tag>');

		const serialized = serializer.serializeToString(xmlDoc.documentElement);
		assert.equal(
			serialized,
			'<root attr="1"><item>hello</item><empty/><!--note--><raw>&lt;tag&gt;</raw></root>',
		);

		const svgDoc = parser.parseFromString(
			'<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>',
			'image/svg+xml',
		);
		assert.equal(svgDoc.documentElement?.localName, 'svg');
		assert.equal(svgDoc.querySelector('circle')?.getAttribute('r'), '4');

		const badXml = parser.parseFromString(
			'<root><unclosed></root>',
			'text/xml',
		);
		assert.equal(badXml.documentElement?.localName, 'parsererror');

		assert.throws(
			() => parser.parseFromString('x', 'application/json'),
			TypeError,
		);
	});
});

describe('P0-DOM-Core: VirtualAbortController & VirtualAbortSignal', () => {
	test('abort, reason, onabort, addEventListener, throwIfAborted', () => {
		const controller = new VirtualAbortController();
		const { signal } = controller;
		assert.ok(signal instanceof VirtualEventTarget);
		assert.equal(signal.aborted, false);
		assert.equal(signal.reason, undefined);
		assert.doesNotThrow(() => signal.throwIfAborted());

		let onabortFired = 0;
		let listenerFired = 0;
		signal.onabort = (ev) => {
			assert.equal(ev.type, 'abort');
			onabortFired++;
		};
		signal.addEventListener('abort', (ev) => {
			assert.equal(ev.type, 'abort');
			listenerFired++;
		});

		controller.abort('custom-reason');
		assert.equal(signal.aborted, true);
		assert.equal(signal.reason, 'custom-reason');
		assert.equal(onabortFired, 1);
		assert.equal(listenerFired, 1);
		assert.throws(
			() => signal.throwIfAborted(),
			(err) => err === 'custom-reason',
		);

		// Second abort is a no-op.
		controller.abort('ignored');
		assert.equal(signal.reason, 'custom-reason');
		assert.equal(onabortFired, 1);
	});

	test('AbortSignal.abort, AbortSignal.any, and AbortSignal.timeout', async () => {
		const preAborted = VirtualAbortSignal.abort();
		assert.equal(preAborted.aborted, true);
		assert.ok(preAborted.reason instanceof VirtualDOMException);
		assert.equal(preAborted.reason.name, 'AbortError');

		const c1 = new VirtualAbortController();
		const c2 = new VirtualAbortController();
		const anySig = VirtualAbortSignal.any([c1.signal, c2.signal]);
		assert.equal(anySig.aborted, false);
		let anyFired = false;
		anySig.addEventListener('abort', () => {
			anyFired = true;
		});
		c2.abort('from-c2');
		assert.equal(anySig.aborted, true);
		assert.equal(anySig.reason, 'from-c2');
		assert.equal(anyFired, true);

		// Already aborted input resolves immediately.
		const immediateAny = VirtualAbortSignal.any([c1.signal, preAborted]);
		assert.equal(immediateAny.aborted, true);
		assert.equal(immediateAny.reason, preAborted.reason);

		const timed = VirtualAbortSignal.timeout(15);
		assert.equal(timed.aborted, false);
		await new Promise((resolve) => {
			timed.addEventListener('abort', () => resolve());
		});
		assert.equal(timed.aborted, true);
		assert.ok(timed.reason instanceof VirtualDOMException);
		assert.equal(timed.reason.name, 'TimeoutError');
	});
});

describe('P0-DOM-Core: VirtualTreeWalker & VirtualNodeFilter', () => {
	test('navigation across elements and custom filters', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const a = doc.createElement('p');
		const t1 = doc.createTextNode('one');
		a.appendChild(t1);
		const b = doc.createElement('section');
		const bChild = doc.createElement('span');
		b.appendChild(bChild);
		const c = doc.createElement('footer');
		root.appendChild(a);
		root.appendChild(b);
		root.appendChild(c);
		doc.appendChild(root);

		const walker = new VirtualTreeWalker(root, VirtualNodeFilter.SHOW_ELEMENT);
		assert.equal(walker.root, root);
		assert.equal(walker.whatToShow, VirtualNodeFilter.SHOW_ELEMENT);
		assert.equal(walker.filter, null);
		assert.equal(walker.currentNode, root);

		assert.equal(walker.firstChild(), a);
		assert.equal(walker.nextSibling(), b);
		assert.equal(walker.firstChild(), bChild);
		assert.equal(walker.parentNode(), b);
		assert.equal(walker.nextSibling(), c);
		assert.equal(walker.previousSibling(), b);
		assert.equal(walker.previousNode(), a);
		assert.equal(walker.nextNode(), b);
		assert.equal(walker.nextNode(), bChild);
		assert.equal(walker.nextNode(), c);
		assert.equal(walker.nextNode(), null);
		assert.equal(walker.parentNode(), null);
		walker.currentNode = root;
		assert.equal(walker.lastChild(), c);

		// FILTER_REJECT skips entire subtree of <section>.
		const filtered = new VirtualTreeWalker(
			root,
			VirtualNodeFilter.SHOW_ELEMENT,
			{
				acceptNode(node) {
					if (node.localName === 'section') {
						return VirtualNodeFilter.FILTER_REJECT;
					}
					return VirtualNodeFilter.FILTER_ACCEPT;
				},
			},
		);
		const visited = [];
		let cur = filtered.nextNode();
		while (cur) {
			visited.push(cur.localName);
			cur = filtered.nextNode();
		}
		assert.deepEqual(visited, ['p', 'footer']);
	});
});

describe('P0-Events: all 16 VirtualEvent subclasses', () => {
	test('UIEvent, MouseEvent, PointerEvent, WheelEvent, FocusEvent', () => {
		const target = new VirtualEventTarget();
		const related = new VirtualEventTarget();

		const ui = new VirtualUIEvent('resize', {
			detail: 2,
			view: target,
			which: 1,
		});
		assert.ok(ui instanceof VirtualEvent);
		assert.equal(ui.type, 'resize');
		assert.equal(ui.detail, 2);
		assert.equal(ui.view, target);
		assert.equal(ui.which, 1);

		const mouse = new VirtualMouseEvent('click', {
			bubbles: true,
			cancelable: true,
			screenX: 100,
			screenY: 200,
			clientX: 15,
			clientY: 25,
			movementX: 3,
			movementY: -4,
			ctrlKey: true,
			shiftKey: false,
			altKey: true,
			metaKey: false,
			modifierCapsLock: true,
			button: 2,
			buttons: 2,
			relatedTarget: related,
		});
		assert.ok(mouse instanceof VirtualUIEvent);
		assert.equal(mouse.clientX, 15);
		assert.equal(mouse.clientY, 25);
		assert.equal(mouse.x, 15);
		assert.equal(mouse.y, 25);
		assert.equal(mouse.pageX, 15);
		assert.equal(mouse.pageY, 25);
		assert.equal(mouse.screenX, 100);
		assert.equal(mouse.screenY, 200);
		assert.equal(mouse.movementX, 3);
		assert.equal(mouse.movementY, -4);
		assert.equal(mouse.button, 2);
		assert.equal(mouse.buttons, 2);
		assert.equal(mouse.relatedTarget, related);
		assert.equal(mouse.getModifierState('Control'), true);
		assert.equal(mouse.getModifierState('Alt'), true);
		assert.equal(mouse.getModifierState('CapsLock'), true);
		assert.equal(mouse.getModifierState('Shift'), false);

		const coalesced = new VirtualPointerEvent('pointermove', { pointerId: 7 });
		const ptr = new VirtualPointerEvent('pointerdown', {
			pointerId: 7,
			width: 12,
			height: 14,
			pressure: 0.5,
			tangentialPressure: 0.1,
			tiltX: 10,
			tiltY: -5,
			twist: 45,
			altitudeAngle: 1.2,
			azimuthAngle: 0.4,
			pointerType: 'pen',
			isPrimary: true,
			persistentDeviceId: 99,
			coalescedEvents: [coalesced],
			predictedEvents: [coalesced],
		});
		assert.ok(ptr instanceof VirtualMouseEvent);
		assert.equal(ptr.pointerId, 7);
		assert.equal(ptr.width, 12);
		assert.equal(ptr.height, 14);
		assert.equal(ptr.pressure, 0.5);
		assert.equal(ptr.tangentialPressure, 0.1);
		assert.equal(ptr.tiltX, 10);
		assert.equal(ptr.tiltY, -5);
		assert.equal(ptr.twist, 45);
		assert.equal(ptr.altitudeAngle, 1.2);
		assert.equal(ptr.azimuthAngle, 0.4);
		assert.equal(ptr.pointerType, 'pen');
		assert.equal(ptr.isPrimary, true);
		assert.equal(ptr.persistentDeviceId, 99);
		assert.deepEqual(ptr.getCoalescedEvents(), [coalesced]);
		assert.deepEqual(ptr.getPredictedEvents(), [coalesced]);

		const wheel = new VirtualWheelEvent('wheel', {
			deltaX: 10,
			deltaY: 40,
			deltaZ: 0,
			deltaMode: VirtualWheelEvent.DOM_DELTA_LINE,
		});
		assert.ok(wheel instanceof VirtualMouseEvent);
		assert.equal(wheel.deltaX, 10);
		assert.equal(wheel.deltaY, 40);
		assert.equal(wheel.deltaZ, 0);
		assert.equal(wheel.deltaMode, 1);
		assert.equal(VirtualWheelEvent.DOM_DELTA_PIXEL, 0);
		assert.equal(VirtualWheelEvent.DOM_DELTA_PAGE, 2);

		const focus = new VirtualFocusEvent('focusout', { relatedTarget: related });
		assert.ok(focus instanceof VirtualUIEvent);
		assert.equal(focus.relatedTarget, related);
	});

	test('KeyboardEvent, InputEvent, and DOM dispatch integration', () => {
		const doc = new VirtualDocument();
		const btn = doc.createElement('button');
		doc.appendChild(btn);

		const kb = new VirtualKeyboardEvent('keydown', {
			bubbles: true,
			cancelable: true,
			key: 'Enter',
			code: 'NumpadEnter',
			location: VirtualKeyboardEvent.DOM_KEY_LOCATION_NUMPAD,
			shiftKey: true,
			repeat: true,
			isComposing: false,
			keyCode: 13,
			charCode: 13,
		});
		assert.ok(kb instanceof VirtualUIEvent);
		assert.equal(kb.key, 'Enter');
		assert.equal(kb.code, 'NumpadEnter');
		assert.equal(kb.location, 3);
		assert.equal(kb.shiftKey, true);
		assert.equal(kb.repeat, true);
		assert.equal(kb.keyCode, 13);
		assert.equal(kb.getModifierState('Shift'), true);

		let received = null;
		doc.addEventListener('keydown', (ev) => {
			received = ev;
			ev.preventDefault();
		});
		const notCanceled = btn.dispatchEvent(kb);
		assert.equal(notCanceled, false);
		assert.equal(received, kb);

		const range = new VirtualRange(doc);
		const input = new VirtualInputEvent('beforeinput', {
			data: 'a',
			inputType: 'insertText',
			isComposing: true,
			targetRanges: [range],
		});
		assert.ok(input instanceof VirtualUIEvent);
		assert.equal(input.data, 'a');
		assert.equal(input.inputType, 'insertText');
		assert.equal(input.isComposing, true);
		assert.deepEqual(input.getTargetRanges(), [range]);
	});

	test('Message, Error, PromiseRejection, Close, Progress, Storage, HashChange, PopState, Submit events', () => {
		const msg = new VirtualMessageEvent('message', {
			data: { ok: true },
			origin: 'https://example.com',
			lastEventId: 'evt-1',
			ports: ['port1'],
		});
		assert.deepEqual(msg.data, { ok: true });
		assert.equal(msg.origin, 'https://example.com');
		assert.equal(msg.lastEventId, 'evt-1');
		assert.deepEqual(msg.ports, ['port1']);
		assert.equal(Object.isFrozen(msg.ports), true);

		const cause = new Error('boom');
		const errEv = new VirtualErrorEvent('error', {
			message: 'boom',
			filename: 'app.js',
			lineno: 10,
			colno: 5,
			error: cause,
		});
		assert.equal(errEv.message, 'boom');
		assert.equal(errEv.filename, 'app.js');
		assert.equal(errEv.lineno, 10);
		assert.equal(errEv.colno, 5);
		assert.equal(errEv.error, cause);

		const settled = Promise.resolve();
		const rej = new VirtualPromiseRejectionEvent('unhandledrejection', {
			promise: settled,
			reason: 'fail',
		});
		assert.equal(rej.promise, settled);
		assert.equal(rej.reason, 'fail');
		assert.throws(
			() => new VirtualPromiseRejectionEvent('unhandledrejection', {}),
			TypeError,
		);

		const close = new VirtualCloseEvent('close', {
			wasClean: true,
			code: 1000,
			reason: 'normal',
		});
		assert.equal(close.wasClean, true);
		assert.equal(close.code, 1000);
		assert.equal(close.reason, 'normal');

		const progress = new VirtualProgressEvent('progress', {
			lengthComputable: true,
			loaded: 512,
			total: 1024,
		});
		assert.equal(progress.lengthComputable, true);
		assert.equal(progress.loaded, 512);
		assert.equal(progress.total, 1024);

		const fakeStorage = {};
		const storage = new VirtualStorageEvent('storage', {
			key: 'theme',
			oldValue: 'light',
			newValue: 'dark',
			url: 'https://example.com/',
			storageArea: fakeStorage,
		});
		assert.equal(storage.key, 'theme');
		assert.equal(storage.oldValue, 'light');
		assert.equal(storage.newValue, 'dark');
		assert.equal(storage.url, 'https://example.com/');
		assert.equal(storage.storageArea, fakeStorage);

		const hash = new VirtualHashChangeEvent('hashchange', {
			oldURL: 'https://example.com/#a',
			newURL: 'https://example.com/#b',
		});
		assert.equal(hash.oldURL, 'https://example.com/#a');
		assert.equal(hash.newURL, 'https://example.com/#b');

		const pop = new VirtualPopStateEvent('popstate', {
			state: { page: 2 },
			hasUAVisualTransition: true,
		});
		assert.deepEqual(pop.state, { page: 2 });
		assert.equal(pop.hasUAVisualTransition, true);

		const doc = new VirtualDocument();
		const submitBtn = doc.createElement('button');
		const submit = new VirtualSubmitEvent('submit', {
			bubbles: true,
			cancelable: true,
			submitter: submitBtn,
		});
		assert.equal(submit.submitter, submitBtn);
		assert.equal(submit.bubbles, true);
		assert.equal(submit.cancelable, true);
	});

	test('styleEl.sheet.insertRule and document.styleSheets[0].insertRule sync to style textContent', () => {
		const doc = new api.VirtualDocument({ url: 'https://www.google.com/' });
		doc.parseHTML('<!doctype html><html><head></head><body></body></html>');
		const styleEngine = new api.ScopedStyleEngine('sheet-test');
		const target = {};
		const handle = api.installWorkerDomGlobals(target, {
			doc,
			styleEngine,
			url: 'https://www.google.com/',
			origin: 'https://www.google.com',
		});
		try {
			const styleEl = handle.document.createElement('style');
			styleEl.textContent = 'body { margin: 0; }';
			handle.document.head.appendChild(styleEl);

			assert.equal(handle.document.styleSheets.length, 1);
			assert.equal(handle.document.styleSheets[0], styleEl.sheet);
			assert.equal(styleEl.sheet.cssRules.length, 1);

			const idx1 = styleEl.sheet.insertRule('.a { color: red; }', 1);
			assert.equal(idx1, 1);
			assert.equal(styleEl.sheet.cssRules.length, 2);
			assert.match(styleEl.textContent, /\.a\s*\{\s*color:\s*red;?\s*\}/);

			const idx2 = handle.document.styleSheets[0].insertRule(
				'.b { display: block; }',
				0,
			);
			assert.equal(idx2, 0);
			assert.equal(handle.document.styleSheets[0].cssRules.length, 3);
			assert.match(styleEl.textContent, /\.b\s*\{\s*display:\s*block;?\s*\}/);

			handle.document.styleSheets[0].deleteRule(1);
			assert.equal(styleEl.sheet.cssRules.length, 2);

			// Google Closure _.Yha pattern: document.implementation.createHTMLDocument("")
			const subDoc = handle.document.implementation.createHTMLDocument('');
			const subStyle = subDoc.createElement('style');
			subDoc.head.appendChild(subStyle);
			assert.ok(subStyle.sheet);
			assert.equal(subStyle.sheet.insertRule('.g { opacity: 1; }', 0), 0);
			assert.equal(subStyle.sheet.cssRules.length, 1);
			assert.equal(subDoc.styleSheets.length, 1);
			assert.equal(subDoc.styleSheets[0], subStyle.sheet);
			subDoc.dispose();
		} finally {
			handle.dispose();
			doc.dispose();
		}
	});
});
