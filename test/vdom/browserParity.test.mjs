import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createShadowFrame } from '../../dist/vdom.mjs';

function createMockHostDocument() {
	let idCounter = 0;

	function makeStyle() {
		const props = new Map();
		return {
			get cssText() {
				return Array.from(props.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				props.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) props.set(k, v);
				}
			},
			setProperty(name, value) {
				props.set(name, String(value));
			},
			removeProperty(name) {
				props.delete(name);
			},
			getPropertyValue(name) {
				return props.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			scrollTop: 0,
			scrollLeft: 0,
			ownerDocument: null,
			get firstChild() {
				return node.childNodes[0] ?? null;
			},
			get lastChild() {
				return node.childNodes[node.childNodes.length - 1] ?? null;
			},
			get textContent() {
				if (nodeType === 3 || nodeType === 8) return textVal;
				if (node.childNodes.length === 0) return textVal;
				return node.childNodes.map((c) => c.textContent ?? '').join('');
			},
			set textContent(v) {
				textVal = String(v ?? '');
				node.childNodes = [];
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
			},
			setAttribute(name, value) {
				attrs.set(name, String(value));
			},
			getAttribute(name) {
				return attrs.has(name) ? attrs.get(name) : null;
			},
			removeAttribute(name) {
				attrs.delete(name);
			},
			appendChild(child) {
				if (child.nodeType === 11 && !child.mode) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.appendChild(item);
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				child.parentNode = node;
				node.childNodes.push(child);
				return child;
			},
			insertBefore(child, ref) {
				if (!ref) return node.appendChild(child);
				if (child.nodeType === 11 && !child.mode) {
					const moved = child.childNodes.slice();
					for (const item of moved) node.insertBefore(item, ref);
					return child;
				}
				if (child.parentNode) child.parentNode.removeChild(child);
				const idx = node.childNodes.indexOf(ref);
				child.parentNode = node;
				if (idx === -1) node.childNodes.push(child);
				else node.childNodes.splice(idx, 0, child);
				return child;
			},
			removeChild(child) {
				const idx = node.childNodes.indexOf(child);
				if (idx !== -1) node.childNodes.splice(idx, 1);
				child.parentNode = null;
				return child;
			},
			replaceChild(next, old) {
				const idx = node.childNodes.indexOf(old);
				if (idx !== -1) {
					if (next.parentNode) next.parentNode.removeChild(next);
					next.parentNode = node;
					old.parentNode = null;
					node.childNodes[idx] = next;
				}
				return old;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr.mode = mode;
				sr.host = node;
				sr.ownerDocument = doc;
				node._closedShadow = sr;
				if (mode === 'open') node.shadowRoot = sr;
				return sr;
			},
			addEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				if (!listeners.has(key)) listeners.set(key, []);
				listeners.get(key).push(fn);
			},
			removeEventListener(type, fn, opts) {
				const capture =
					typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
				const key = `${type}:${capture ? 'c' : 'b'}`;
				const arr = listeners.get(key);
				if (!arr) return;
				const idx = arr.indexOf(fn);
				if (idx !== -1) arr.splice(idx, 1);
			},
			_listeners: listeners,
		};
		return node;
	}

	const createdTags = [];
	const doc = {
		createdTags,
		createElement(tag) {
			createdTags.push(String(tag).toLowerCase());
			const node = makeNode(1, tag, 'http://www.w3.org/1999/xhtml');
			node.ownerDocument = doc;
			return node;
		},
		createElementNS(ns, tag) {
			createdTags.push(String(tag).toLowerCase());
			const node = makeNode(1, tag, ns);
			node.ownerDocument = doc;
			return node;
		},
		createDocumentFragment() {
			const node = makeNode(11, '#document-fragment');
			node.ownerDocument = doc;
			return node;
		},
		createTextNode(text) {
			const node = makeNode(3);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
		createComment(text) {
			const node = makeNode(8);
			node.textContent = text;
			node.ownerDocument = doc;
			return node;
		},
	};
	return doc;
}

function createTestFrame(
	tabId,
	html = '<!doctype html><html><head></head><body><main id="app"></main></body></html>',
) {
	const hostDoc = createMockHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId,
		url: 'https://parity.example/page',
		hostDocument: hostDoc,
		inProcess: true,
	});
	frame.loadHTML(html, 'https://parity.example/page');
	return { frame, hostDoc, container };
}

describe('VDOM ShadowFrame browser parity (dist/vdom.mjs)', () => {
	test('1. Singleton constructors, prototype chains, and Symbol.toStringTag', async () => {
		const { frame } = createTestFrame('parity-singletons');
		try {
			const raw = await frame.eval(`JSON.stringify({
				navProto: Object.getPrototypeOf(navigator) === Navigator.prototype,
				locProto: Object.getPrototypeOf(location) === Location.prototype,
				histProto: Object.getPrototypeOf(history) === History.prototype,
				screenProto: Object.getPrototypeOf(screen) === Screen.prototype,
				perfProto: Object.getPrototypeOf(performance) === Performance.prototype,
				navInstanceof: navigator instanceof Navigator,
				locInstanceof: location instanceof Location,
				histInstanceof: history instanceof History,
				screenInstanceof: screen instanceof Screen,
				perfInstanceof: performance instanceof Performance,
				navTag: Navigator.prototype[Symbol.toStringTag],
				perfTag: Performance.prototype[Symbol.toStringTag],
				locTag: Location.prototype[Symbol.toStringTag],
				histTag: History.prototype[Symbol.toStringTag],
				screenTag: Screen.prototype[Symbol.toStringTag],
				screenIsEventTarget: Screen.prototype instanceof EventTarget,
				screenInstanceIsEventTarget: screen instanceof EventTarget,
				perfIsEventTarget: Performance.prototype instanceof EventTarget,
			})`);
			const r = JSON.parse(raw);
			assert.equal(r.navProto, true);
			assert.equal(r.locProto, true);
			assert.equal(r.histProto, true);
			assert.equal(r.screenProto, true);
			assert.equal(r.perfProto, true);
			assert.equal(r.navInstanceof, true);
			assert.equal(r.locInstanceof, true);
			assert.equal(r.histInstanceof, true);
			assert.equal(r.screenInstanceof, true);
			assert.equal(r.perfInstanceof, true);
			assert.equal(r.navTag, 'Navigator');
			assert.equal(r.perfTag, 'Performance');
			assert.equal(r.locTag, 'Location');
			assert.equal(r.histTag, 'History');
			assert.equal(r.screenTag, 'Screen');
			assert.equal(r.screenIsEventTarget, true);
			assert.equal(r.screenInstanceIsEventTarget, true);
			assert.equal(r.perfIsEventTarget, true);
		} finally {
			frame.dispose();
		}
	});

	test('2. WebIDL inheritance chains survive bundled/minified dist/vdom.mjs', async () => {
		const { frame } = createTestFrame('parity-webidl');
		try {
			const raw = await frame.eval(`JSON.stringify({
				// CharacterData / Node hierarchy
				textCharData: Text.prototype instanceof CharacterData,
				commentCharData: Comment.prototype instanceof CharacterData,
				cdataText: CDATASection.prototype instanceof Text,
				cdataCharData: CDATASection.prototype instanceof CharacterData,
				charDataNode: CharacterData.prototype instanceof Node,

				// XMLHttpRequest hierarchy
				xhrXhrTarget: XMLHttpRequest.prototype instanceof XMLHttpRequestEventTarget,
				xhrTargetEventTarget: XMLHttpRequestEventTarget.prototype instanceof EventTarget,
				xhrEventTarget: XMLHttpRequest.prototype instanceof EventTarget,

				// SVG hierarchy
				svgPathGeom: SVGPathElement.prototype instanceof SVGGeometryElement,
				svgGeomGraphics: SVGGeometryElement.prototype instanceof SVGGraphicsElement,
				svgGraphicsSvg: SVGGraphicsElement.prototype instanceof SVGElement,
				svgElemElem: SVGElement.prototype instanceof Element,

				// Web Audio hierarchy
				oscScheduled: OscillatorNode.prototype instanceof AudioScheduledSourceNode,
				scheduledAudioNode: AudioScheduledSourceNode.prototype instanceof AudioNode,
				gainAudioNode: GainNode.prototype instanceof AudioNode,
				audioNodeEventTarget: AudioNode.prototype instanceof EventTarget,
				audioCtxBase: AudioContext.prototype instanceof BaseAudioContext,
				offlineAudioCtxBase: OfflineAudioContext.prototype instanceof BaseAudioContext,
				baseAudioCtxEventTarget: BaseAudioContext.prototype instanceof EventTarget,

				// Animation & CSSOM hierarchy
				keyframeAnimEffect: KeyframeEffect.prototype instanceof AnimationEffect,
				docTimelineAnimTimeline: DocumentTimeline.prototype instanceof AnimationTimeline,
				cssSheetStyleSheet: CSSStyleSheet.prototype instanceof StyleSheet,
				cssMediaCondition: CSSMediaRule.prototype instanceof CSSConditionRule,
				cssConditionCssRule: CSSConditionRule.prototype instanceof CSSRule,

				// Geometry & Range hierarchy
				domRectReadOnly: DOMRect.prototype instanceof DOMRectReadOnly,
				domPointReadOnly: DOMPoint.prototype instanceof DOMPointReadOnly,
				domMatrixReadOnly: DOMMatrix.prototype instanceof DOMMatrixReadOnly,
				rangeAbstractRange: Range.prototype instanceof AbstractRange,

				// HTML element constructor inheritance
				imageHtmlElem: Image.prototype instanceof HTMLElement,
				canvasHtmlElem: HTMLCanvasElement.prototype instanceof HTMLElement,
				mediaHtmlElem: HTMLMediaElement.prototype instanceof HTMLElement,
				audioMediaElem: Audio.prototype instanceof HTMLMediaElement,
				audioHtmlElem: Audio.prototype instanceof HTMLElement,
			})`);
			const r = JSON.parse(raw);
			for (const [key, value] of Object.entries(r)) {
				assert.equal(value, true, `expected ${key} to be true`);
			}
		} finally {
			frame.dispose();
		}
	});

	test('3. Missing Chromium intersect Firefox constructors, aliases, and window fundamentals', async () => {
		const { frame } = createTestFrame('parity-constructors');
		try {
			const raw = await frame.eval(`(() => {
				const opt = new Option('Label', 'val');
				const ctorNames = [
					// SVG*
					'SVGElement',
					'SVGGraphicsElement',
					'SVGGeometryElement',
					'SVGPathElement',
					'SVGSVGElement',
					'SVGCircleElement',
					'SVGRectElement',
					'SVGLineElement',
					'SVGPolygonElement',
					'SVGTextElement',
					'SVGUseElement',
					'SVGDefsElement',
					'SVGLinearGradientElement',
					'SVGTransform',
					'SVGMatrix',
					'SVGPoint',
					'SVGRect',
					'SVGLength',
					'SVGAngle',
					'SVGAnimatedLength',
					'SVGAnimatedString',
					// WebGL*
					'WebGLRenderingContext',
					'WebGL2RenderingContext',
					'WebGLBuffer',
					'WebGLFramebuffer',
					'WebGLProgram',
					'WebGLRenderbuffer',
					'WebGLShader',
					'WebGLTexture',
					'WebGLUniformLocation',
					'WebGLVertexArrayObject',
					'WebGLActiveInfo',
					'WebGLShaderPrecisionFormat',
					'WebGLContextEvent',
					// Audio*
					'Audio',
					'AudioContext',
					'BaseAudioContext',
					'OfflineAudioContext',
					'AudioNode',
					'AudioScheduledSourceNode',
					'AudioParam',
					'AudioBuffer',
					'AudioBufferSourceNode',
					'AudioDestinationNode',
					'AudioListener',
					'AudioWorklet',
					'AudioWorkletNode',
					'AnalyserNode',
					'BiquadFilterNode',
					'GainNode',
					'OscillatorNode',
					'DynamicsCompressorNode',
					'PannerNode',
					'StereoPannerNode',
					// Streams
					'ReadableStream',
					'WritableStream',
					'TransformStream',
					'ReadableStreamDefaultReader',
					'WritableStreamDefaultWriter',
					'TextEncoderStream',
					'TextDecoderStream',
					// RTC*
					'RTCPeerConnection',
					'RTCSessionDescription',
					'RTCIceCandidate',
					'RTCDataChannel',
					'RTCRtpSender',
					'RTCRtpReceiver',
					'RTCRtpTransceiver',
					'RTCDtlsTransport',
					'RTCIceTransport',
					'RTCSctpTransport',
					'RTCPeerConnectionIceEvent',
					'RTCDataChannelEvent',
					'RTCTrackEvent',
					// IDB*
					'IDBFactory',
					'IDBDatabase',
					'IDBObjectStore',
					'IDBIndex',
					'IDBTransaction',
					'IDBRequest',
					'IDBOpenDBRequest',
					'IDBCursor',
					'IDBCursorWithValue',
					'IDBKeyRange',
					'IDBVersionChangeEvent',
					// XML / XPath
					'XPathEvaluator',
					'XPathExpression',
					'XMLSerializer',
					'XMLDocument',
					// Observers & Entries
					'MutationRecord',
					'ResizeObserverEntry',
					'IntersectionObserverEntry',
					// URLPattern & Scheduler
					'URLPattern',
					'Scheduler',
					// Collections
					'HTMLAllCollection',
					'HTMLFormControlsCollection',
					'HTMLOptionsCollection',
					'RadioNodeList',
					// Singletons
					'Navigator',
					'Location',
					'History',
					'Screen',
					'Performance',
				];
				const ctorTypes = {};
				for (const name of ctorNames) {
					ctorTypes[name] = typeof globalThis[name];
				}
				return JSON.stringify({
					optTag: opt.tagName,
					optValue: opt.value,
					optText: opt.text,
					optIsHtmlOpt: opt instanceof HTMLOptionElement,
					optIsHtmlElem: opt instanceof HTMLElement,
					webkitUrlMatch: webkitURL === URL,
					webkitMatrixMatch: WebKitCSSMatrix === DOMMatrix,
					ctorTypes,
					crossOriginIsolatedType: typeof crossOriginIsolated,
					clientInfoMatch: clientInformation === navigator,
					requestIdleCallbackType: typeof requestIdleCallback,
					reportErrorType: typeof reportError,
					onClickInWindow: 'onclick' in window,
					onLoadInWindow: 'onload' in window,
					onInputInWindow: 'oninput' in window,
					onClickInDocProto: 'onclick' in Document.prototype,
					onClickInHtmlElemProto: 'onclick' in HTMLElement.prototype,
					consoleTag: console[Symbol.toStringTag],
					consoleObjectTag: Object.prototype.toString.call(console),
					wsProtoTag: WebSocket.prototype[Symbol.toStringTag],
					wtProtoTag: WebTransport.prototype[Symbol.toStringTag],
				});
			})()`);
			const r = JSON.parse(raw);

			assert.equal(r.optTag, 'OPTION');
			assert.equal(r.optValue, 'val');
			assert.equal(r.optIsHtmlOpt, true);
			assert.equal(r.optIsHtmlElem, true);

			assert.equal(r.webkitUrlMatch, true);
			assert.equal(r.webkitMatrixMatch, true);

			for (const [name, type] of Object.entries(r.ctorTypes)) {
				assert.equal(
					type,
					'function',
					`expected typeof ${name} === 'function', got ${type}`,
				);
			}

			assert.equal(r.crossOriginIsolatedType, 'boolean');
			assert.equal(r.clientInfoMatch, true);
			assert.equal(r.requestIdleCallbackType, 'function');
			assert.equal(r.reportErrorType, 'function');
			assert.equal(r.onClickInWindow, true);
			assert.equal(r.onLoadInWindow, true);
			assert.equal(r.onInputInWindow, true);
			assert.equal(r.onClickInDocProto, true);
			assert.equal(r.onClickInHtmlElemProto, true);
			assert.equal(r.consoleTag, 'console');
			assert.equal(r.consoleObjectTag, '[object console]');
			assert.equal(r.wsProtoTag, 'WebSocket');
			assert.equal(r.wtProtoTag, 'WebTransport');
			assert.equal(r.optText, 'Label');
		} finally {
			frame.dispose();
		}
	});

	test('4. Core DOM fundamentals: Node constants, getElementsByName, document element children, rawtext <script>, custom elements, [native code]', async () => {
		const { frame } = createTestFrame(
			'parity-dom-core',
			'<!doctype html><html><head></head><body><input name="foo" id="i1"><div name="foo" id="d1"></div><span name="bar" id="s1"></span></body></html>',
		);
		try {
			const raw = await frame.eval(`(() => {
				const byName = document.getElementsByName('foo');
				const byNameIds = Array.from(byName).map((el) => el.id);
				const disconnected = document.createElement('div');
				const firstInput = document.getElementById('i1');

				const script = document.createElement('script');
				const rawCode = 'for(let i=0;i<n;i++)x=a>0?1:2;';
				script.innerHTML = rawCode;

				class MyEl extends HTMLElement {
					constructor() {
						super();
						this.flag = 42;
					}
				}
				customElements.define('x-upgraded', MyEl);
				const upgraded = document.createElement('x-upgraded');

				return JSON.stringify({
					nodeProtoElem: Node.prototype.ELEMENT_NODE,
					nodeProtoText: Node.prototype.TEXT_NODE,
					nodeProtoDoc: Node.prototype.DOCUMENT_NODE,
					nodeCtorElem: Node.ELEMENT_NODE,
					nodeCtorText: Node.TEXT_NODE,
					nodeCtorDoc: Node.DOCUMENT_NODE,
					hasGetRootNode: typeof Node.prototype.getRootNode === 'function',
					disconnectedRootSelf: disconnected.getRootNode() === disconnected,
					rootNodeType: document.body.getRootNode().nodeType,
					hasGetAttribute: typeof Element.prototype.getAttribute === 'function',
					firstInputAttr: firstInput.getAttribute('name'),
					hasGetElementsByName: typeof Document.prototype.getElementsByName === 'function',
					byNameLen: byName.length,
					byNameIds,
					firstElemChildIsHtml: document.firstElementChild === document.documentElement,
					lastElemChildIsHtml: document.lastElementChild === document.documentElement,
					childElemCount: document.childElementCount,
					scriptInnerHtml: script.innerHTML,
					scriptTextContent: script.textContent,
					scriptChildCount: script.childNodes.length,
					scriptChildNodeType: script.firstChild ? script.firstChild.nodeType : null,
					upgradedFlag: upgraded.flag,
					upgradedInstanceof: upgraded instanceof MyEl,
					upgradedHtmlElem: upgraded instanceof HTMLElement,
					fnToStringNav: Function.prototype.toString.call(Navigator),
					fnToStringCreateElem: Function.prototype.toString.call(document.createElement),
					fnToStringFetch: Function.prototype.toString.call(fetch),
					fnToStringWindow: Function.prototype.toString.call(Window),
				});
			})()`);
			const r = JSON.parse(raw);

			assert.equal(r.nodeProtoElem, 1);
			assert.equal(r.nodeProtoText, 3);
			assert.equal(r.nodeProtoDoc, 9);
			assert.equal(r.nodeCtorElem, 1);
			assert.equal(r.nodeCtorText, 3);
			assert.equal(r.nodeCtorDoc, 9);
			assert.equal(r.hasGetRootNode, true);
			assert.equal(r.disconnectedRootSelf, true);
			assert.equal(r.rootNodeType, 9);
			assert.equal(r.hasGetAttribute, true);
			assert.equal(r.firstInputAttr, 'foo');
			assert.equal(r.hasGetElementsByName, true);
			assert.equal(r.byNameLen, 2);
			assert.deepEqual(r.byNameIds, ['i1', 'd1']);

			assert.equal(r.firstElemChildIsHtml, true);
			assert.equal(r.lastElemChildIsHtml, true);
			assert.equal(r.childElemCount, 1);

			assert.equal(r.scriptInnerHtml, 'for(let i=0;i<n;i++)x=a>0?1:2;');
			assert.equal(r.scriptTextContent, 'for(let i=0;i<n;i++)x=a>0?1:2;');
			assert.equal(r.scriptChildCount, 1);
			assert.equal(r.scriptChildNodeType, 3);

			assert.equal(r.upgradedFlag, 42);
			assert.equal(r.upgradedInstanceof, true);
			assert.equal(r.upgradedHtmlElem, true);

			assert.match(r.fnToStringNav, /\[native code\]/);
			assert.match(r.fnToStringCreateElem, /\[native code\]/);
			assert.match(r.fnToStringFetch, /\[native code\]/);
			assert.match(r.fnToStringWindow, /\[native code\]/);
		} finally {
			frame.dispose();
		}
	});

	test('window.event is [Replaceable] and dispatchEvent enforces re-entrancy and TypeError checks', async () => {
		const { frame } = createTestFrame('replaceable-window-event');
		try {
			const raw = await frame.eval(`
				var beforeEventType = typeof window.event;
				var seen = [];
				var reentrantErr = null;
				window.addEventListener('focus-visible-polyfill-ready', function (ev) {
					seen.push(ev.type + ':' + ev.eventPhase);
					try {
						window.dispatchEvent(ev);
					} catch (e) {
						reentrantErr = e.name + ':' + e.message;
					}
				});
				var event;
				event = new CustomEvent('focus-visible-polyfill-ready');
				var dispatched = window.dispatchEvent(event);
				var afterPhase = event.eventPhase;
				var undefErr = null;
				try {
					window.dispatchEvent(undefined);
				} catch (e) {
					undefErr = e.name + ':' + e.message;
				}
				JSON.stringify({
					beforeEventType: beforeEventType,
					eventType: event && event.type,
					dispatched: dispatched,
					seen: seen,
					reentrantErr: reentrantErr,
					afterPhase: afterPhase,
					undefErr: undefErr,
				});
			`);
			const r = JSON.parse(raw);
			assert.equal(r.beforeEventType, 'undefined');
			assert.equal(r.eventType, 'focus-visible-polyfill-ready');
			assert.equal(r.dispatched, true);
			assert.deepEqual(r.seen, ['focus-visible-polyfill-ready:2']);
			assert.match(
				r.reentrantErr,
				/InvalidStateError:.*already being dispatched/,
			);
			assert.equal(r.afterPhase, 0);
			assert.match(r.undefErr, /TypeError:.*not of type 'Event'/);
		} finally {
			frame.dispose();
		}
	});
});
