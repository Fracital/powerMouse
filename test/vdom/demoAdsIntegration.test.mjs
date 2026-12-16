import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';

const ADS_PATH = path.resolve(process.cwd(), 'demo/public/pm/ads.js');

function parseSimpleHtmlInto(parent, html, doc) {
	const stack = [parent];
	const tokenRe =
		/<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^>"']*(?:"[^"]*"|'[^']*'))*\s*)\s*(\/?)>|([^<]+)/g;
	let match;
	while ((match = tokenRe.exec(String(html))) !== null) {
		const top = stack[stack.length - 1];
		if (match[1]) {
			const closeTag = match[1].toUpperCase();
			for (let i = stack.length - 1; i > 0; i--) {
				if (stack[i].tagName === closeTag) {
					stack.length = i;
					break;
				}
			}
		} else if (match[2]) {
			const tag = match[2];
			const attrsRaw = match[3] || '';
			const selfClosing =
				Boolean(match[4]) ||
				/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(
					tag,
				);
			const el = doc.createElement(tag);
			const attrRe =
				/([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
			let am;
			while ((am = attrRe.exec(attrsRaw)) !== null) {
				const name = am[1];
				const val = am[2] ?? am[3] ?? am[4] ?? '';
				el.setAttribute(name, val);
			}
			top.appendChild(el);
			if (!selfClosing) {
				stack.push(el);
			}
		} else if (match[5]) {
			const text = match[5]
				.replace(/&amp;/g, '&')
				.replace(/&lt;/g, '<')
				.replace(/&gt;/g, '>')
				.replace(/&quot;/g, '"');
			if (text) {
				top.appendChild(doc.createTextNode(text));
			}
		}
	}
}

function camelToKebab(name) {
	return String(name).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function createStorageMock(initial = {}) {
	const map = new Map(
		Object.entries(initial).map(([k, v]) => [String(k), String(v)]),
	);
	return {
		get length() {
			return map.size;
		},
		key(index) {
			return Array.from(map.keys())[index] ?? null;
		},
		getItem(key) {
			const k = String(key);
			return map.has(k) ? map.get(k) : null;
		},
		setItem(key, value) {
			map.set(String(key), String(value));
		},
		removeItem(key) {
			map.delete(String(key));
		},
		clear() {
			map.clear();
		},
	};
}

function matchesSingleSelector(el, sel) {
	if (!el || el.nodeType !== 1) return false;
	const trimmed = sel.trim();
	if (!trimmed) return false;
	if (trimmed === '*') return true;

	let rest = trimmed;
	const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
	if (tagMatch) {
		if (el.tagName !== tagMatch[1].toUpperCase()) return false;
		rest = rest.slice(tagMatch[0].length);
	}

	while (rest.length > 0) {
		if (rest[0] === '#') {
			const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
			if (!m || el.getAttribute('id') !== m[1]) return false;
			rest = rest.slice(m[0].length);
		} else if (rest[0] === '.') {
			const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
			if (!m || !el.classList.contains(m[1])) return false;
			rest = rest.slice(m[0].length);
		} else if (rest[0] === '[') {
			const m =
				/^\[([a-zA-Z0-9_:-]+)(?:(=|\*=|\^=|\$=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(
					rest,
				);
			if (!m) return false;
			const attrName = m[1];
			const op = m[2];
			const expected = m[3] ?? m[4] ?? m[5] ?? '';
			const actual = el.getAttribute(attrName);
			if (actual === null) return false;
			if (op === '=' && actual !== expected) return false;
			if (op === '*=' && !actual.includes(expected)) return false;
			if (op === '^=' && !actual.startsWith(expected)) return false;
			if (op === '$=' && !actual.endsWith(expected)) return false;
			rest = rest.slice(m[0].length);
		} else {
			return false;
		}
	}
	return true;
}

function matchesSelectorList(el, selector) {
	return String(selector)
		.split(',')
		.some((part) => matchesSingleSelector(el, part));
}

function queryElements(root, selector, firstOnly = false) {
	const out = [];
	const parts = String(selector).trim().split(/\s+/);
	const lastPart = parts[parts.length - 1];

	function walk(node) {
		for (const child of node.childNodes ?? []) {
			if (child.nodeType === 1) {
				if (matchesSelectorList(child, lastPart)) {
					if (parts.length === 1) {
						out.push(child);
						if (firstOnly) return true;
					} else {
						let cur = child.parentNode;
						let idx = parts.length - 2;
						while (cur && idx >= 0) {
							if (cur.nodeType === 1 && matchesSelectorList(cur, parts[idx])) {
								idx -= 1;
							}
							cur = cur.parentNode;
						}
						if (idx < 0) {
							out.push(child);
							if (firstOnly) return true;
						}
					}
				}
				if (walk(child)) return true;
			}
		}
		return false;
	}

	walk(root);
	return out;
}

function createMockBrowserEnv(options = {}) {
	const href = options.url ?? 'https://stomp.fracit.al/';
	const parsedUrl = new URL(href);
	const localStorage = createStorageMock(options.localStorage);
	const sessionStorage = createStorageMock(options.sessionStorage);
	const postedMessages = [];
	const openedUrls = [];
	const scheduledTimers = [];
	const resizeObservers = [];
	const directLoaderCalls = [];
	let timerSeq = 1;
	let nodeSeq = 0;

	const locationObj = {
		get href() {
			return parsedUrl.href;
		},
		get protocol() {
			return parsedUrl.protocol;
		},
		get host() {
			return parsedUrl.host;
		},
		get hostname() {
			return parsedUrl.hostname;
		},
		get port() {
			return parsedUrl.port;
		},
		get pathname() {
			return parsedUrl.pathname;
		},
		get search() {
			return parsedUrl.search;
		},
		get hash() {
			return parsedUrl.hash;
		},
		get origin() {
			return parsedUrl.origin;
		},
		toString() {
			return parsedUrl.href;
		},
	};

	function makeStyle() {
		const map = new Map();
		const target = {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val ?? '').split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim().toLowerCase();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				const k = String(name).toLowerCase();
				if (value === null || value === undefined || value === '') {
					map.delete(k);
				} else {
					map.set(k, String(value));
				}
			},
			removeProperty(name) {
				const k = String(name).toLowerCase();
				const prev = map.get(k) ?? '';
				map.delete(k);
				return prev;
			},
			getPropertyValue(name) {
				return map.get(String(name).toLowerCase()) ?? '';
			},
		};
		return new Proxy(target, {
			get(t, prop) {
				if (prop in t) return t[prop];
				if (typeof prop === 'string') {
					return map.get(camelToKebab(prop)) ?? '';
				}
				return undefined;
			},
			set(t, prop, value) {
				if (prop === 'cssText') {
					t.cssText = value;
					return true;
				}
				if (typeof prop === 'string') {
					t.setProperty(camelToKebab(prop), value);
					return true;
				}
				return false;
			},
		});
	}

	let doc = null;

	function makeNode(nodeType, tagName = '', namespaceURI = null) {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const styleObj = makeStyle();

		const classList = {
			_tokens() {
				return (attrs.get('class') ?? '')
					.split(/\s+/)
					.map((s) => s.trim())
					.filter(Boolean);
			},
			add(...names) {
				const set = new Set(classList._tokens());
				for (const n of names) {
					if (n) set.add(String(n));
				}
				attrs.set('class', Array.from(set).join(' '));
			},
			remove(...names) {
				const set = new Set(classList._tokens());
				for (const n of names) set.delete(String(n));
				attrs.set('class', Array.from(set).join(' '));
			},
			toggle(name, force) {
				const has = classList.contains(name);
				const next = force !== undefined ? Boolean(force) : !has;
				if (next) classList.add(name);
				else classList.remove(name);
				return next;
			},
			contains(name) {
				return classList._tokens().includes(String(name));
			},
		};

		const dataset = new Proxy(
			{},
			{
				get(_, prop) {
					if (typeof prop !== 'string') return undefined;
					return attrs.get(`data-${camelToKebab(prop)}`);
				},
				set(_, prop, val) {
					if (typeof prop !== 'string') return false;
					attrs.set(`data-${camelToKebab(prop)}`, String(val));
					return true;
				},
				deleteProperty(_, prop) {
					if (typeof prop !== 'string') return false;
					attrs.delete(`data-${camelToKebab(prop)}`);
					return true;
				},
			},
		);

		const node = {
			_id: ++nodeSeq,
			nodeType,
			tagName: tagName ? String(tagName).toUpperCase() : '',
			localName: tagName ? String(tagName).toLowerCase() : '',
			namespaceURI,
			parentNode: null,
			childNodes: [],
			style: styleObj,
			classList,
			dataset,
			shadowRoot: null,
			_closedShadow: null,
			ownerDocument: doc,
			inert: false,
			tabIndex: 0,
			get parentElement() {
				return node.parentNode && node.parentNode.nodeType === 1
					? node.parentNode
					: null;
			},
			get children() {
				return node.childNodes.filter((c) => c.nodeType === 1);
			},
			get firstChild() {
				return node.childNodes[0] ?? null;
			},
			get lastChild() {
				return node.childNodes[node.childNodes.length - 1] ?? null;
			},
			get firstElementChild() {
				return node.children[0] ?? null;
			},
			get lastElementChild() {
				const c = node.children;
				return c[c.length - 1] ?? null;
			},
			get isConnected() {
				let cur = node;
				while (cur) {
					if (cur === doc || cur === doc.documentElement) return true;
					cur = cur.parentNode ?? cur.host ?? null;
				}
				return false;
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
			get innerText() {
				return node.textContent;
			},
			set innerText(v) {
				node.textContent = v;
			},
			get innerHTML() {
				return node.childNodes
					.map((c) => {
						if (c.nodeType === 3) return c.textContent;
						if (c.nodeType !== 1) return '';
						const tag = c.localName;
						const attrStr = Array.from(c._attrs.entries())
							.map(([k, v]) => ` ${k}="${String(v)}"`)
							.join('');
						return `<${tag}${attrStr}>${c.innerHTML}</${tag}>`;
					})
					.join('');
			},
			set innerHTML(val) {
				node.childNodes = [];
				textVal = '';
				if (val !== null && val !== undefined && String(val) !== '') {
					parseSimpleHtmlInto(node, String(val), doc);
				}
			},
			get id() {
				return attrs.get('id') ?? '';
			},
			set id(v) {
				attrs.set('id', String(v ?? ''));
			},
			get className() {
				return attrs.get('class') ?? '';
			},
			set className(v) {
				attrs.set('class', String(v ?? ''));
			},
			get hidden() {
				return attrs.has('hidden');
			},
			set hidden(v) {
				if (v) attrs.set('hidden', '');
				else attrs.delete('hidden');
			},
			get href() {
				return attrs.get('href') ?? '';
			},
			set href(v) {
				attrs.set('href', String(v ?? ''));
			},
			get src() {
				return attrs.get('src') ?? '';
			},
			set src(v) {
				attrs.set('src', String(v ?? ''));
			},
			get target() {
				return attrs.get('target') ?? '';
			},
			set target(v) {
				attrs.set('target', String(v ?? ''));
			},
			get rel() {
				return attrs.get('rel') ?? '';
			},
			set rel(v) {
				attrs.set('rel', String(v ?? ''));
			},
			get type() {
				return attrs.get('type') ?? '';
			},
			set type(v) {
				attrs.set('type', String(v ?? ''));
			},
			get title() {
				return attrs.get('title') ?? '';
			},
			set title(v) {
				attrs.set('title', String(v ?? ''));
			},
			setAttribute(name, value) {
				const k = String(name).toLowerCase();
				attrs.set(k, String(value));
				if (k === 'style') {
					styleObj.cssText = String(value);
				}
			},
			getAttribute(name) {
				const k = String(name).toLowerCase();
				return attrs.has(k) ? attrs.get(k) : null;
			},
			hasAttribute(name) {
				return attrs.has(String(name).toLowerCase());
			},
			removeAttribute(name) {
				attrs.delete(String(name).toLowerCase());
			},
			append(...items) {
				for (const item of items) {
					node.appendChild(
						typeof item === 'string' ? doc.createTextNode(item) : item,
					);
				}
			},
			prepend(...items) {
				const first = node.firstChild;
				for (const item of items) {
					node.insertBefore(
						typeof item === 'string' ? doc.createTextNode(item) : item,
						first,
					);
				}
			},
			replaceChildren(...items) {
				for (const c of node.childNodes) {
					c.parentNode = null;
				}
				node.childNodes = [];
				textVal = '';
				node.append(...items);
			},
			appendChild(child) {
				if (child.nodeType === 11 && !child._isShadowRoot) {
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
				if (child.nodeType === 11 && !child._isShadowRoot) {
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
			remove() {
				if (node.parentNode) node.parentNode.removeChild(node);
			},
			contains(other) {
				let cur = other;
				while (cur) {
					if (cur === node) return true;
					cur = cur.parentNode;
				}
				return false;
			},
			matches(selector) {
				return matchesSelectorList(node, selector);
			},
			closest(selector) {
				let cur = node;
				while (cur && cur.nodeType === 1) {
					if (matchesSelectorList(cur, selector)) return cur;
					cur = cur.parentNode;
				}
				return null;
			},
			querySelector(selector) {
				return queryElements(node, selector, true)[0] ?? null;
			},
			querySelectorAll(selector) {
				return queryElements(node, selector, false);
			},
			getElementsByTagName(tag) {
				const upper = String(tag).toUpperCase();
				return queryElements(node, upper === '*' ? '*' : tag, false);
			},
			getElementsByClassName(cls) {
				return queryElements(node, `.${String(cls).trim()}`, false);
			},
			getBoundingClientRect() {
				const w = Number.parseFloat(styleObj.width) || 300;
				const h =
					Number.parseFloat(styleObj.height) ||
					(node.id === 'pmSideAd' ? (options.sidePanelHeight ?? 900) : 600);
				return {
					x: 0,
					y: 0,
					left: 0,
					top: 0,
					width: w,
					height: h,
					right: w,
					bottom: h,
				};
			},
			get offsetWidth() {
				return node.getBoundingClientRect().width;
			},
			get offsetHeight() {
				return node.getBoundingClientRect().height;
			},
			get clientWidth() {
				return node.getBoundingClientRect().width;
			},
			get clientHeight() {
				return node.getBoundingClientRect().height;
			},
			attachShadow({ mode }) {
				const sr = makeNode(11, '#shadow-root');
				sr._isShadowRoot = true;
				sr.mode = mode;
				sr.host = node;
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
			dispatchEvent(rawEvent) {
				const ev = {
					bubbles: true,
					cancelable: true,
					defaultPrevented: false,
					...rawEvent,
					target: rawEvent?.target ?? node,
					currentTarget: node,
					preventDefault() {
						ev.defaultPrevented = true;
					},
					stopPropagation() {
						ev._stopped = true;
					},
				};
				const path = [];
				let cur = node;
				while (cur) {
					path.push(cur);
					cur = cur.parentNode;
				}
				for (let i = path.length - 1; i >= 0 && !ev._stopped; i--) {
					ev.currentTarget = path[i];
					for (const fn of (
						path[i]._listeners.get(`${ev.type}:c`) ?? []
					).slice()) {
						fn.call(path[i], ev);
					}
				}
				for (let i = 0; i < path.length && !ev._stopped; i++) {
					ev.currentTarget = path[i];
					const propFn = path[i][`on${ev.type}`];
					if (typeof propFn === 'function') {
						propFn.call(path[i], ev);
					}
					for (const fn of (
						path[i]._listeners.get(`${ev.type}:b`) ?? []
					).slice()) {
						fn.call(path[i], ev);
					}
					if (!ev.bubbles) break;
				}
				return !ev.defaultPrevented;
			},
			click() {
				node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
			},
			_listeners: listeners,
			_attrs: attrs,
		};

		if (tagName && String(tagName).toLowerCase() === 'iframe') {
			node.contentWindow = {
				postMessage(msg, targetOrigin = '*') {
					postedMessages.push({
						via: 'iframe',
						element: node,
						data: msg,
						targetOrigin,
					});
				},
				addEventListener() {},
				removeEventListener() {},
			};
		}

		return node;
	}

	const docListeners = new Map();
	doc = {
		hidden: false,
		readyState: options.readyState ?? 'complete',
		location: locationObj,
		head: null,
		body: null,
		documentElement: null,
		createElement(tag) {
			const el = makeNode(1, tag, 'http://www.w3.org/1999/xhtml');
			el.ownerDocument = doc;
			return el;
		},
		createElementNS(ns, tag) {
			const el = makeNode(1, tag, ns);
			el.ownerDocument = doc;
			return el;
		},
		createTextNode(text) {
			const n = makeNode(3);
			n.textContent = text;
			n.ownerDocument = doc;
			return n;
		},
		createComment(text) {
			const n = makeNode(8);
			n.textContent = text;
			n.ownerDocument = doc;
			return n;
		},
		createDocumentFragment() {
			const f = makeNode(11, '#document-fragment');
			f.ownerDocument = doc;
			return f;
		},
		getElementById(id) {
			return queryElements(doc.documentElement, `#${id}`, true)[0] ?? null;
		},
		querySelector(sel) {
			return queryElements(doc.documentElement, sel, true)[0] ?? null;
		},
		querySelectorAll(sel) {
			return queryElements(doc.documentElement, sel, false);
		},
		addEventListener(type, fn) {
			if (!docListeners.has(type)) docListeners.set(type, []);
			docListeners.get(type).push(fn);
		},
		removeEventListener(type, fn) {
			const arr = docListeners.get(type);
			if (!arr) return;
			const idx = arr.indexOf(fn);
			if (idx !== -1) arr.splice(idx, 1);
		},
		dispatchEvent(ev) {
			for (const fn of (docListeners.get(ev.type) ?? []).slice()) {
				fn.call(doc, ev);
			}
			return true;
		},
	};

	const htmlEl = doc.createElement('html');
	const headEl = doc.createElement('head');
	const bodyEl = doc.createElement('body');
	htmlEl.appendChild(headEl);
	htmlEl.appendChild(bodyEl);
	doc.documentElement = htmlEl;
	doc.head = headEl;
	doc.body = bodyEl;

	if (typeof options.setupDom === 'function') {
		options.setupDom(doc);
	}

	const winListeners = new Map();

	class MockResizeObserver {
		constructor(cb) {
			this._cb = cb;
			this._observed = [];
			resizeObservers.push(this);
		}
		observe(el) {
			this._observed.push(el);
		}
		unobserve(el) {
			const idx = this._observed.indexOf(el);
			if (idx !== -1) this._observed.splice(idx, 1);
		}
		disconnect() {
			this._observed.length = 0;
		}
		_trigger() {
			const entries = this._observed.map((target) => ({
				target,
				contentRect: target.getBoundingClientRect(),
			}));
			this._cb(entries, this);
		}
	}

	class MockIntersectionObserver {
		constructor(cb) {
			this._cb = cb;
		}
		observe(target) {
			this._cb([{ isIntersecting: true, target }]);
		}
		disconnect() {}
	}

	class MockMutationObserver {
		constructor(cb) {
			this._cb = cb;
		}
		observe() {}
		disconnect() {}
		takeRecords() {
			return [];
		}
	}

	class MockEvent {
		constructor(type, init = {}) {
			this.type = type;
			this.bubbles = Boolean(init.bubbles);
			this.cancelable = Boolean(init.cancelable);
		}
	}

	class MockCustomEvent extends MockEvent {
		constructor(type, init = {}) {
			super(type, init);
			this.detail = init.detail;
		}
	}

	class MockMessageEvent extends MockEvent {
		constructor(type, init = {}) {
			super(type, init);
			this.data = init.data;
			this.origin = init.origin ?? '';
			this.source = init.source ?? null;
		}
	}

	const prefetched = [];
	const mockDirectLoader = {
		stats() {
			return { cached: 0, inflight: 0 };
		},
		async prefetch(urls, kind) {
			prefetched.push({ urls, kind });
		},
		dispose() {},
		async mount(iframe, url, mountOpts) {
			directLoaderCalls.push({
				method: 'mount',
				target: iframe,
				url,
				options: mountOpts,
			});
			if (options.directMountError) {
				throw new Error(String(options.directMountError));
			}
			return {
				iframe,
				url,
				postMessage(msg, targetOrigin = '*') {
					postedMessages.push({
						via: 'DirectLoader.mount',
						data: msg,
						targetOrigin,
					});
				},
				destroy() {},
				dispose() {},
			};
		},
	};

	if (options.withMountShadow !== false) {
		mockDirectLoader.mountShadow = async (container, url, mountOpts) => {
			directLoaderCalls.push({
				method: 'mountShadow',
				target: container,
				url,
				options: mountOpts,
			});
			if (options.directMountError) {
				throw new Error(String(options.directMountError));
			}
			return {
				container,
				url,
				postMessage(msg, targetOrigin = '*') {
					postedMessages.push({
						via: 'DirectLoader.mountShadow',
						data: msg,
						targetOrigin,
					});
				},
				eval: async () => undefined,
				destroy() {},
				dispose() {},
			};
		};
	}

	let directLoaderCreateOpts = null;
	const mockController = {
		isReady: true,
		directTransport() {
			return { id: 'mock-direct-transport' };
		},
		shields: {
			get(host) {
				if (typeof options.shieldsForHost === 'function') {
					return options.shieldsForHost(host);
				}
				return null;
			},
		},
	};

	const win = {
		document: doc,
		location: locationObj,
		localStorage,
		sessionStorage,
		innerWidth: options.innerWidth ?? 1440,
		innerHeight: options.innerHeight ?? 900,
		devicePixelRatio: 1,
		ResizeObserver: MockResizeObserver,
		IntersectionObserver: MockIntersectionObserver,
		MutationObserver: MockMutationObserver,
		Event: MockEvent,
		CustomEvent: MockCustomEvent,
		MessageEvent: MockMessageEvent,
		URL,
		URLSearchParams,
		Date,
		Math,
		console,
		STOMP_CONFIG: options.stompConfig ?? {},
		STOMP_ASSETS: {},
		controller: options.controller === null ? null : mockController,
		__pmAdblockDisabled: Boolean(options.adblockDisabled),
		__mockImport: async (specifier) => {
			if (String(specifier).includes('direct.mjs')) {
				return {
					async createDirectLoader(opts) {
						directLoaderCreateOpts = opts;
						return mockDirectLoader;
					},
				};
			}
			if (String(specifier).includes('controller.mjs')) {
				return {
					async createDirectTransport() {
						return { id: 'mock-created-transport' };
					},
				};
			}
			throw new Error(`Unexpected dynamic import in ads test: ${specifier}`);
		},
		matchMedia(query) {
			return {
				matches: true,
				media: String(query),
				addEventListener() {},
				removeEventListener() {},
			};
		},
		requestAnimationFrame(fn) {
			const id = timerSeq++;
			const entry = {
				id,
				kind: 'raf',
				delay: 16,
				fired: false,
				fn,
				cleared: false,
			};
			scheduledTimers.push(entry);
			queueMicrotask(() => {
				if (!entry.cleared && !entry.fired) {
					entry.fired = true;
					fn(Date.now());
				}
			});
			return id;
		},
		cancelAnimationFrame(id) {
			const t = scheduledTimers.find((e) => e.id === id);
			if (t) t.cleared = true;
		},
		setTimeout(fn, delay = 0, ...args) {
			const id = timerSeq++;
			const entry = {
				id,
				kind: 'timeout',
				delay: Number(delay) || 0,
				fired: false,
				fn: () => fn(...args),
				cleared: false,
			};
			scheduledTimers.push(entry);
			return id;
		},
		clearTimeout(id) {
			const t = scheduledTimers.find((e) => e.id === id);
			if (t) t.cleared = true;
		},
		setInterval(fn, delay = 0, ...args) {
			const id = timerSeq++;
			const entry = {
				id,
				kind: 'interval',
				delay: Number(delay) || 0,
				fired: false,
				fn: () => fn(...args),
				cleared: false,
			};
			scheduledTimers.push(entry);
			return id;
		},
		clearInterval(id) {
			const t = scheduledTimers.find((e) => e.id === id);
			if (t) t.cleared = true;
		},
		postMessage(msg, targetOrigin = '*') {
			postedMessages.push({
				via: 'window',
				data: msg,
				targetOrigin,
			});
		},
		open(url, target, features) {
			openedUrls.push({ url, target, features });
			return null;
		},
		addEventListener(type, fn) {
			if (!winListeners.has(type)) winListeners.set(type, []);
			winListeners.get(type).push(fn);
		},
		removeEventListener(type, fn) {
			const arr = winListeners.get(type);
			if (!arr) return;
			const idx = arr.indexOf(fn);
			if (idx !== -1) arr.splice(idx, 1);
		},
		dispatchEvent(ev) {
			const propFn = win[`on${ev.type}`];
			if (typeof propFn === 'function') {
				propFn.call(win, ev);
			}
			for (const fn of (winListeners.get(ev.type) ?? []).slice()) {
				fn.call(win, ev);
			}
			return true;
		},
	};
	win.window = win;
	win.self = win;
	win.top = win;
	win.globalThis = win;

	const ctx = vm.createContext(win);
	if (fs.existsSync(ADS_PATH)) {
		const rawCode = fs.readFileSync(ADS_PATH, 'utf8');
		const code = rawCode.replace(/\bimport\s*\(/g, '__mockImport(');
		vm.runInContext(code, ctx, { filename: ADS_PATH });
	}

	async function flushTimersUpTo(maxDelayMs = 5000) {
		for (let round = 0; round < 6; round++) {
			const due = scheduledTimers.filter(
				(t) =>
					t.kind === 'timeout' &&
					!t.cleared &&
					!t.fired &&
					t.delay <= maxDelayMs,
			);
			for (const t of due) {
				t.fired = true;
				t.fn();
			}
			await Promise.resolve();
			await Promise.resolve();
			await new Promise((r) => setTimeout(r, 0));
		}
	}

	return {
		win,
		doc,
		localStorage,
		postedMessages,
		openedUrls,
		scheduledTimers,
		resizeObservers,
		directLoaderCalls,
		prefetched,
		getDirectLoaderCreateOpts: () => directLoaderCreateOpts,
		dispatchWindowMessage(data, origin = 'https://fracit.al') {
			win.dispatchEvent(
				new MockMessageEvent('message', {
					data,
					origin,
					source: null,
				}),
			);
		},
		sendFrameBridgeMessage(msg) {
			if (typeof directLoaderCreateOpts?.onFrameMessage === 'function') {
				directLoaderCreateOpts.onFrameMessage(msg);
			} else {
				win.dispatchEvent(
					new MockMessageEvent('message', {
						data: { __frAd: true, ...msg },
						origin: 'https://fracit.al',
						source: null,
					}),
				);
			}
		},
		flushTimersUpTo,
		async flushMicrotasks() {
			await Promise.resolve();
			await Promise.resolve();
			await new Promise((r) => setTimeout(r, 0));
		},
		cleanup() {
			for (const t of scheduledTimers) {
				t.cleared = true;
			}
		},
	};
}

function walkAllElements(root, out = []) {
	if (!root) return out;
	if (root.nodeType === 1) out.push(root);
	if (root._closedShadow) {
		walkAllElements(root._closedShadow, out);
	}
	if (root.shadowRoot && root.shadowRoot !== root._closedShadow) {
		walkAllElements(root.shadowRoot, out);
	}
	for (const child of root.childNodes ?? []) {
		walkAllElements(child, out);
	}
	return out;
}

function findElementByText(root, matcher) {
	const els = walkAllElements(root);
	for (const el of els) {
		const txt = (el.textContent ?? '').trim();
		if (!txt) continue;
		const hit =
			typeof matcher === 'string'
				? txt === matcher || txt.includes(matcher)
				: matcher.test(txt);
		if (hit && el.children.length === 0) {
			return el;
		}
	}
	for (const el of els) {
		const txt = (el.textContent ?? '').trim();
		if (!txt) continue;
		const hit =
			typeof matcher === 'string'
				? txt === matcher || txt.includes(matcher)
				: matcher.test(txt);
		if (hit) return el;
	}
	return null;
}

function isVisible(el) {
	if (!el) return false;
	if (el.hidden || el.hasAttribute('hidden')) return false;
	if (el.classList.contains('hidden')) return false;
	if (el.style.display === 'none') return false;
	if (el.style.visibility === 'hidden') return false;
	if (el.style.opacity === '0') return false;
	return true;
}

function ensureAdsPresent() {
	assert.equal(fs.existsSync(ADS_PATH), true, `expected ${ADS_PATH} to exist`);
}

describe('Demo pm/ads.js Integration', () => {
	test('1. ?noads query parameter and file: protocol skip ad boot safely', () => {
		ensureAdsPresent();

		const noAdsEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/?noads',
		});
		try {
			assert.equal(noAdsEnv.win.__pmAds.isEnabled(), false);
			assert.equal(noAdsEnv.doc.getElementById('pmSideAd'), null);
			assert.equal(noAdsEnv.directLoaderCalls.length, 0);
		} finally {
			noAdsEnv.cleanup();
		}

		const fileEnv = createMockBrowserEnv({
			url: 'file:///home/dev/offline.html',
		});
		try {
			assert.equal(fileEnv.win.__pmAds.isEnabled(), false);
			assert.equal(fileEnv.doc.getElementById('pmSideAd'), null);
			assert.equal(fileEnv.directLoaderCalls.length, 0);
		} finally {
			fileEnv.cleanup();
		}
	});

	test('2. SideAd mounts with Close, Support Us (https://fracit.al/), and hidden 1 hour without ads button initially', async () => {
		ensureAdsPresent();

		const env = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
		});
		try {
			await env.flushMicrotasks();

			const sidePanel = env.doc.getElementById('pmSideAd');
			assert.ok(sidePanel, 'expected #pmSideAd panel to be mounted');
			assert.equal(isVisible(sidePanel), true);

			const closeBtn = findElementByText(sidePanel, /^Close$/i)?.closest(
				'button',
			);
			const supportBtn = findElementByText(sidePanel, /Support Us/i)?.closest(
				'button, a',
			);
			const rewardBtn = findElementByText(
				sidePanel,
				/1 hour without ads/i,
			)?.closest('button');

			assert.ok(closeBtn, 'expected Close button to be mounted');
			assert.equal(isVisible(closeBtn), true);

			assert.ok(supportBtn, 'expected Support Us button to be mounted');
			assert.equal(isVisible(supportBtn), true);
			supportBtn.click();
			assert.equal(env.openedUrls.length, 1);
			assert.equal(env.openedUrls[0].url, 'https://fracit.al/');

			assert.ok(rewardBtn, 'expected 1 hour without ads button to be mounted');
			assert.equal(
				rewardBtn.hidden,
				true,
				'expected 1 hour without ads button to be hidden initially',
			);
		} finally {
			env.cleanup();
		}
	});

	test('3. rewarded-ready reveals 1 hour without ads, click triggers overlay + { __frAdCmd: "show-rewarded" }, and rewarded-granted sets fr:adFreeUntil (~1h) & hides ads', async () => {
		ensureAdsPresent();

		const env = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
		});
		try {
			// Run 1500ms scheduleRewardedFrame timer so rewardedDirectFrame is mounted.
			await env.flushTimersUpTo(2000);

			env.dispatchWindowMessage({
				__frAd: true,
				tag: 'rewarded',
				state: 'rewarded-ready',
			});
			await env.flushMicrotasks();

			const sidePanel = env.doc.getElementById('pmSideAd');
			const rewardBtn = findElementByText(
				sidePanel,
				/1 hour without ads/i,
			)?.closest('button');
			assert.ok(rewardBtn);
			assert.equal(rewardBtn.hidden, false);

			rewardBtn.click();
			await env.flushMicrotasks();

			const overlay = env.doc.querySelector('.pmRewardedOverlay');
			assert.ok(overlay, 'expected .pmRewardedOverlay element');
			assert.equal(overlay.classList.contains('active'), true);
			assert.equal(overlay.getAttribute('aria-hidden'), 'false');

			const showCmd = env.postedMessages.find(
				(m) => m.data && m.data.__frAdCmd === 'show-rewarded',
			);
			assert.ok(
				showCmd,
				`expected { __frAdCmd: 'show-rewarded' }, saw: ${JSON.stringify(env.postedMessages)}`,
			);

			const beforeGrant = Date.now();
			env.dispatchWindowMessage({
				__frAd: true,
				tag: 'rewarded',
				state: 'rewarded-granted',
				seconds: 15,
			});
			env.dispatchWindowMessage({
				__frAd: true,
				tag: 'rewarded',
				state: 'rewarded-closed',
				seconds: 15,
			});
			await env.flushMicrotasks();

			const adFreeRaw = env.localStorage.getItem('fr:adFreeUntil');
			assert.ok(
				adFreeRaw,
				'expected fr:adFreeUntil to be stored in localStorage',
			);
			const deltaMs = Number(adFreeRaw) - beforeGrant;
			assert.ok(
				deltaMs >= 55 * 60 * 1000 && deltaMs <= 65 * 60 * 1000,
				`expected fr:adFreeUntil ~1 hour from now, got deltaMs=${deltaMs}`,
			);

			assert.equal(env.win.__pmAds.isAdFreeNow(), true);
			assert.equal(env.win.__pmAds.isEnabled(), false);
			assert.equal(isVisible(sidePanel), false);
			assert.equal(sidePanel.getAttribute('aria-hidden'), 'true');
		} finally {
			env.cleanup();
		}
	});

	test('4. Close button hides card cleanly with 5-10 min cooldown timer', async () => {
		ensureAdsPresent();

		const env = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
		});
		try {
			await env.flushMicrotasks();

			const sidePanel = env.doc.getElementById('pmSideAd');
			const closeBtn = findElementByText(sidePanel, /^Close$/i)?.closest(
				'button',
			);
			assert.ok(closeBtn);

			const timerCountBefore = env.scheduledTimers.length;
			closeBtn.click();
			await env.flushMicrotasks();

			assert.equal(isVisible(sidePanel), false);
			assert.equal(sidePanel.getAttribute('aria-hidden'), 'true');
			assert.equal(env.doc.body.classList.contains('pm-ads-open'), false);

			const cooldownTimers = env.scheduledTimers
				.slice(timerCountBefore)
				.filter(
					(t) =>
						t.kind === 'timeout' &&
						!t.cleared &&
						t.delay >= 5 * 60 * 1000 &&
						t.delay <= 10 * 60 * 1000,
				);
			assert.equal(
				cooldownTimers.length,
				1,
				`expected 5-10 min cooldown timer, saw: ${JSON.stringify(env.scheduledTimers.slice(timerCountBefore).map((t) => t.delay))}`,
			);
		} finally {
			env.cleanup();
		}
	});

	test('5. Fallback card renders (Support Us -> https://fracit.al/) when slots fail / empty / error', async () => {
		ensureAdsPresent();

		const env = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			withMountShadow: true,
		});
		try {
			await env.flushMicrotasks();

			// First failure on left-rail-2 retries left-rail-1.
			const firstCall = env.directLoaderCalls.find((c) =>
				c.url.includes('left-rail-2'),
			);
			assert.ok(firstCall);
			const firstTag = new URL(firstCall.url).searchParams.get('t');
			env.sendFrameBridgeMessage({ tag: firstTag, state: 'empty' });
			await env.flushMicrotasks();

			// Second failure on left-rail-1 triggers fallback card.
			const secondCall = env.directLoaderCalls.find((c) =>
				c.url.includes('left-rail-1'),
			);
			assert.ok(secondCall);
			const secondTag = new URL(secondCall.url).searchParams.get('t');
			env.sendFrameBridgeMessage({ tag: secondTag, state: 'error' });
			await env.flushMicrotasks();

			const fallbackCard = env.doc.querySelector('.pmFallbackCard');
			assert.ok(fallbackCard, 'expected .pmFallbackCard to render');
			const ctaBtn = fallbackCard.querySelector('.pmFallbackCta');
			assert.ok(ctaBtn);
			assert.equal(ctaBtn.textContent, 'Support Us');
			ctaBtn.click();
			assert.equal(env.openedUrls.length, 1);
			assert.equal(env.openedUrls[0].url, 'https://fracit.al/');
		} finally {
			env.cleanup();
		}
	});

	test('6. DirectLoader.mountShadow is preferred when present and falls back cleanly to mount when absent', async () => {
		ensureAdsPresent();

		const shadowEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			withMountShadow: true,
		});
		try {
			await shadowEnv.flushMicrotasks();
			const sideShadowCalls = shadowEnv.directLoaderCalls.filter(
				(c) => c.method === 'mountShadow' && c.url.includes('fracit.al/_/v'),
			);
			const sideIframeCalls = shadowEnv.directLoaderCalls.filter(
				(c) => c.method === 'mount' && c.url.includes('left-rail'),
			);
			assert.ok(sideShadowCalls.length >= 1);
			assert.equal(sideIframeCalls.length, 0);
		} finally {
			shadowEnv.cleanup();
		}

		const mountOnlyEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			withMountShadow: false,
		});
		try {
			await mountOnlyEnv.flushMicrotasks();
			const sideMountCalls = mountOnlyEnv.directLoaderCalls.filter(
				(c) => c.method === 'mount' && c.url.includes('left-rail'),
			);
			assert.ok(sideMountCalls.length >= 1);
			assert.ok(
				mountOnlyEnv.doc.querySelector('iframe.pmSideAdFrame'),
				'expected fallback iframe.pmSideAdFrame when mountShadow is absent',
			);
		} finally {
			mountOnlyEnv.cleanup();
		}
	});

	test('7. handleAdSlot(slot, frame) respects ad-free and adblock state and calls slot.mount / mountShadow when enabled', async () => {
		ensureAdsPresent();

		// 7a. Enabled + ensureShadowHost -> calls DirectLoader.mountShadow
		const shadowSlotEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			withMountShadow: true,
		});
		try {
			const frameEl = shadowSlotEnv.doc.createElement('div');
			shadowSlotEnv.doc.body.appendChild(frameEl);
			const mockFrame = {
				id: 'f1',
				element: frameEl,
				url: 'https://news.example/',
			};
			const shadowHost = shadowSlotEnv.doc.createElement('div');
			const slotEvents = [];
			const mockSlot = {
				slotId: 'slot-1',
				frameId: 'f1',
				url: 'https://news.example/',
				kind: 'medium-rect',
				width: 300,
				height: 250,
				source: 'cosmetic',
				async ensureShadowHost(opts) {
					slotEvents.push({ type: 'ensureShadowHost', opts });
					return shadowHost;
				},
				mount(url, opts) {
					slotEvents.push({ type: 'mount', url, opts });
				},
				reveal() {
					slotEvents.push({ type: 'reveal' });
				},
				collapse() {
					slotEvents.push({ type: 'collapse' });
				},
			};

			shadowSlotEnv.win.__pmAds.handleAdSlot(mockSlot, mockFrame);
			await shadowSlotEnv.flushTimersUpTo(2500);

			assert.ok(
				slotEvents.some((e) => e.type === 'ensureShadowHost'),
				'expected ensureShadowHost to be called',
			);
			const mountedShadow = shadowSlotEnv.directLoaderCalls.find(
				(c) => c.method === 'mountShadow' && c.target === shadowHost,
			);
			assert.ok(
				mountedShadow,
				'expected DirectLoader.mountShadow to mount into ensureShadowHost() element',
			);
		} finally {
			shadowSlotEnv.cleanup();
		}

		// 7b. Enabled + no ensureShadowHost/ensureFrame -> calls slot.mount
		const directSlotEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
		});
		try {
			const frameEl = directSlotEnv.doc.createElement('div');
			directSlotEnv.doc.body.appendChild(frameEl);
			const mockFrame = {
				id: 'f2',
				element: frameEl,
				url: 'https://blog.example/',
			};
			const slotMountCalls = [];
			const mockSlot = {
				slotId: 'slot-2',
				frameId: 'f2',
				url: 'https://blog.example/',
				kind: 'leaderboard',
				width: 728,
				height: 90,
				source: 'shim',
				mount(url, opts) {
					slotMountCalls.push({ url, opts });
				},
				reveal() {},
				collapse() {},
			};

			directSlotEnv.win.__pmAds.handleAdSlot(mockSlot, mockFrame);
			await directSlotEnv.flushTimersUpTo(2500);

			assert.equal(slotMountCalls.length, 1);
			assert.ok(
				slotMountCalls[0].url.startsWith('https://fracit.al/_/v?'),
				slotMountCalls[0].url,
			);
		} finally {
			directSlotEnv.cleanup();
		}

		// 7c. Ad-free active (fr:adFreeUntil in future): collapses and skips mount
		const adFreeEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			localStorage: {
				'fr:adFreeUntil': String(Date.now() + 30 * 60 * 1000),
			},
		});
		try {
			const frameEl = adFreeEnv.doc.createElement('div');
			adFreeEnv.doc.body.appendChild(frameEl);
			let collapsed = false;
			let mounted = false;
			adFreeEnv.win.__pmAds.handleAdSlot(
				{
					slotId: 'slot-3',
					frameId: 'f3',
					url: 'https://news.example/',
					kind: 'medium-rect',
					width: 300,
					height: 250,
					source: 'cosmetic',
					async ensureShadowHost() {
						mounted = true;
						return adFreeEnv.doc.createElement('div');
					},
					mount() {
						mounted = true;
					},
					reveal() {},
					collapse() {
						collapsed = true;
					},
				},
				{ id: 'f3', element: frameEl, url: 'https://news.example/' },
			);
			await adFreeEnv.flushTimersUpTo(2500);
			assert.equal(collapsed, true);
			assert.equal(mounted, false);
		} finally {
			adFreeEnv.cleanup();
		}

		// 7d. Adblock / shields disabled state (__pmAdblockDisabled or aggressive shield): collapses and skips mount
		const adblockEnv = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
			adblockDisabled: true,
		});
		try {
			const frameEl = adblockEnv.doc.createElement('div');
			adblockEnv.doc.body.appendChild(frameEl);
			let collapsed = false;
			let mounted = false;
			adblockEnv.win.__pmAds.handleAdSlot(
				{
					slotId: 'slot-4',
					frameId: 'f4',
					url: 'https://news.example/',
					kind: 'medium-rect',
					width: 300,
					height: 250,
					source: 'cosmetic',
					async ensureShadowHost() {
						mounted = true;
						return adblockEnv.doc.createElement('div');
					},
					mount() {
						mounted = true;
					},
					reveal() {},
					collapse() {
						collapsed = true;
					},
				},
				{ id: 'f4', element: frameEl, url: 'https://news.example/' },
			);
			await adblockEnv.flushTimersUpTo(2500);
			assert.equal(collapsed, true);
			assert.equal(mounted, false);
		} finally {
			adblockEnv.cleanup();
		}
	});

	test('8. ad clicks preserve redirect URL and pass { fromAd: true } while Support Us passes { fromAd: false }', async () => {
		ensureAdsPresent();

		const env = createMockBrowserEnv({
			url: 'https://stomp.fracit.al/',
		});
		try {
			const routedClicks = [];
			env.win.__pmAdsOpenUrl = (url, opts) => {
				routedClicks.push({ url, fromAd: Boolean(opts?.fromAd) });
			};
			await env.flushMicrotasks();

			const sidePanel = env.doc.getElementById('pmSideAd');
			const supportBtn = findElementByText(sidePanel, /Support Us/i)?.closest(
				'button, a',
			);
			assert.ok(supportBtn);
			supportBtn.click();
			assert.equal(routedClicks.length, 1);
			assert.equal(routedClicks[0].url, 'https://fracit.al/');
			assert.equal(routedClicks[0].fromAd, false);

			const loaderOpts = env.getDirectLoaderCreateOpts();
			const clickUrl =
				'https://adclick.g.doubleclick.net/aclk?sa=l&adurl=https%3A%2F%2Fadvertiser.example%2Flanding';
			loaderOpts.onOpen(clickUrl);
			assert.equal(routedClicks.length, 2);
			assert.equal(routedClicks[1].url, clickUrl);
			assert.equal(routedClicks[1].fromAd, true);
		} finally {
			env.cleanup();
		}
	});
});
