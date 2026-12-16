import assert from 'node:assert/strict';
import test from 'node:test';
import {
	DEFAULT_AD_RENDER_MODE as CONTROLLER_DEFAULT_AD_RENDER_MODE,
	DEFAULT_RENDER_MODE as CONTROLLER_DEFAULT_RENDER_MODE,
} from '../../dist/controller.mjs';
import {
	coalesceMutationBatch,
	createRestrictedLocationProxy,
	createRestrictedWindowProxy,
	createSecurityError,
	createShadowFrame,
	DEFAULT_AD_RENDER_MODE,
	DEFAULT_RENDER_MODE,
	MUTATION_OP,
	ViewportHost,
	VirtualDocument,
} from '../../dist/vdom.mjs';

function createFakeHostDocument() {
	let idCounter = 0;

	function makeStyle() {
		const map = new Map();
		return {
			get cssText() {
				return Array.from(map.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				map.clear();
				for (const part of String(val).split(';')) {
					const idx = part.indexOf(':');
					if (idx === -1) continue;
					const k = part.slice(0, idx).trim();
					const v = part.slice(idx + 1).trim();
					if (k) map.set(k, v);
				}
			},
			setProperty(name, value) {
				map.set(name, String(value));
			},
			removeProperty(name) {
				map.delete(name);
			},
			getPropertyValue(name) {
				return map.get(name) ?? '';
			},
		};
	}

	function makeNode(nodeType, tagName = '') {
		const attrs = new Map();
		const listeners = new Map();
		let textVal = '';
		const node = {
			_id: ++idCounter,
			nodeType,
			tagName: tagName.toUpperCase(),
			parentNode: null,
			childNodes: [],
			style: makeStyle(),
			shadowRoot: null,
			ownerDocument: null,
			get firstChild() {
				return node.childNodes[0] ?? null;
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
				if (child.nodeType === 11 && !child._isShadowRoot) {
					const children = child.childNodes.slice();
					for (const c of children) {
						node.appendChild(c);
					}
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
					const children = child.childNodes.slice();
					for (const c of children) {
						node.insertBefore(c, ref);
					}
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
					...rawEvent,
					target: rawEvent.target ?? node,
					_stopped: false,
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
					const list = path[i]._listeners?.get(`${ev.type}:c`);
					if (list) {
						for (const fn of list.slice()) fn(ev);
					}
				}
				for (let i = 0; i < path.length && !ev._stopped; i++) {
					const list = path[i]._listeners?.get(`${ev.type}:b`);
					if (list) {
						for (const fn of list.slice()) fn(ev);
					}
					if (!ev.bubbles) break;
				}
				return true;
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
			const el = makeNode(1, tag);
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
	};
	return doc;
}

function findHostNodeByAttr(root, attrName, attrValue) {
	if (!root) return null;
	if (root.nodeType === 1 && root.getAttribute(attrName) === attrValue) {
		return root;
	}
	for (const child of root.childNodes ?? []) {
		const hit = findHostNodeByAttr(child, attrName, attrValue);
		if (hit) return hit;
	}
	return null;
}

function collectHostElements(root, out = []) {
	if (!root) return out;
	if (root.nodeType === 1) out.push(root);
	for (const child of root.childNodes ?? []) {
		collectHostElements(child, out);
	}
	return out;
}

function assertSecurityError(fn, label) {
	let caught = null;
	try {
		fn();
	} catch (err) {
		caught = err;
	}
	assert.ok(caught, `Expected SecurityError for ${label}`);
	assert.equal(caught.name, 'SecurityError', `name mismatch for ${label}`);
	assert.equal(caught.code, 18, `code mismatch for ${label}`);
}

test('Default Render Mode Gating: normal browsing defaults to iframe and ad replacement defaults to shadow', () => {
	assert.equal(DEFAULT_RENDER_MODE, 'iframe');
	assert.equal(CONTROLLER_DEFAULT_RENDER_MODE, 'iframe');
	assert.equal(DEFAULT_AD_RENDER_MODE, 'shadow');
	assert.equal(CONTROLLER_DEFAULT_AD_RENDER_MODE, 'shadow');
});

test('Restricted Cross-Origin WindowProxy and Location (WHATWG) direct unit tests', async () => {
	const secErr = createSecurityError(
		'https://caller.test',
		'https://other.test',
		'document',
	);
	assert.equal(secErr.name, 'SecurityError');
	assert.equal(secErr.code, 18);

	const navigations = [];
	const actions = [];
	const childDoc = new VirtualDocument({ url: 'https://other.test/embed' });
	const deliveredEvents = [];
	childDoc.addEventListener('message', (ev) => deliveredEvents.push(ev));

	let closedFlag = false;
	const parentObj = { tag: 'parent' };
	const topObj = { tag: 'top' };
	const openerObj = { tag: 'opener' };

	const win = createRestrictedWindowProxy({
		getCallerOrigin: () => 'https://caller.test',
		getTargetOrigin: () => 'https://other.test',
		getParent: () => parentObj,
		getTop: () => topObj,
		getOpener: () => openerObj,
		getLength: () => 2,
		isClosed: () => closedFlag,
		navigateFn: (url) => navigations.push(url),
		blurFn: () => actions.push('blur'),
		focusFn: () => actions.push('focus'),
		closeFn: () => {
			closedFlag = true;
			actions.push('close');
		},
		postMessageFn: (message, targetOrigin) => {
			if (targetOrigin === '*' || targetOrigin === 'https://other.test') {
				childDoc.dispatchEvent({
					type: 'message',
					data: message,
					origin: 'https://caller.test',
					source: parentObj,
				});
			}
		},
	});

	assert.equal(win.window, win);
	assert.equal(win.self, win);
	assert.equal(win.frames, win);
	assert.equal(win.parent, parentObj);
	assert.equal(win.top, topObj);
	assert.equal(win.opener, openerObj);
	assert.equal(win.length, 2);
	assert.equal(win.closed, false);
	assert.equal(win.then, undefined);

	// Returning a cross-origin proxy from an async function must resolve cleanly.
	const asyncResolved = await (async () => win)();
	assert.equal(asyncResolved, win);

	win.blur();
	win.focus();
	win.postMessage({ hello: 'world' }, 'https://other.test');
	win.close();
	assert.equal(win.closed, true);
	assert.deepEqual(actions, ['blur', 'focus', 'close']);
	assert.equal(deliveredEvents.length, 1);
	assert.deepEqual(deliveredEvents[0].data, { hello: 'world' });
	assert.equal(deliveredEvents[0].origin, 'https://caller.test');
	assert.equal(deliveredEvents[0].source, parentObj);

	assertSecurityError(() => win.document, 'win.document');
	assertSecurityError(() => win.eval, 'win.eval');
	assertSecurityError(() => win.foo, 'win.foo');
	assertSecurityError(() => {
		win.foo = 1;
	}, 'win.foo = 1');
	assertSecurityError(() => 'document' in win, "'document' in win");
	assertSecurityError(() => Object.keys(win), 'Object.keys(win)');
	assertSecurityError(
		() => Object.defineProperty(win, 'x', { value: 1 }),
		'Object.defineProperty(win, "x")',
	);
	assertSecurityError(() => delete win.x, 'delete win.x');

	// Cross-origin Location via win.location and standalone createRestrictedLocationProxy.
	assert.equal(win.location.then, undefined);
	const asyncLoc = await (async () => win.location)();
	assert.equal(asyncLoc, win.location);

	win.location.href = 'https://other.test/next';
	win.location.replace('https://other.test/replaced');
	assert.deepEqual(navigations, [
		'https://other.test/next',
		'https://other.test/replaced',
	]);

	assertSecurityError(() => win.location.href, 'win.location.href getter');
	assertSecurityError(() => win.location.pathname, 'win.location.pathname');
	assertSecurityError(
		() => Object.keys(win.location),
		'Object.keys(win.location)',
	);

	const standaloneNavs = [];
	const loc = createRestrictedLocationProxy(
		() => 'https://caller.test',
		() => 'https://other.test',
		(url) => standaloneNavs.push(url),
	);
	assert.equal(loc.then, undefined);
	loc.href = 'https://other.test/standalone-href';
	loc.replace('https://other.test/standalone-replace');
	assert.deepEqual(standaloneNavs, [
		'https://other.test/standalone-href',
		'https://other.test/standalone-replace',
	]);
	assertSecurityError(() => loc.href, 'loc.href getter');
	assertSecurityError(() => loc.pathname, 'loc.pathname');
	assertSecurityError(() => Object.keys(loc), 'Object.keys(loc)');
});

test('Restricted Cross-Origin WindowProxy and Location inside ShadowFrame realm', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'shadow-whatwg-proxy',
		url: 'https://site.example/app',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<iframe id="xorigin" src="https://other.origin/embed"></iframe>
			</body>
		</html>`,
		'https://site.example/app',
	);

	const syncResultJson = await frame.eval(`(() => {
		const iframe = document.getElementById('xorigin');
		const win = iframe.contentWindow;
		const captureSec = (fn) => {
			try {
				fn();
				return null;
			} catch (err) {
				return { name: err?.name ?? null, code: err?.code ?? null };
			}
		};

		window.__asyncResolvedOk = false;
		(async () => win)().then((resolved) => {
			window.__asyncResolvedOk = resolved === win;
		});

		const allowed = {
			selfWindow: win.window === win,
			selfRef: win.self === win,
			framesRef: win.frames === win,
			parentIsParent: win.parent === window,
			topIsTop: win.top === window,
			openerIsNull: win.opener === null,
			lengthIsZero: win.length === 0,
			closedIsFalse: win.closed === false,
			thenIsUndefined: win.then === undefined,
			hasLocation: Boolean(win.location),
			hasBlur: typeof win.blur === 'function',
			hasClose: typeof win.close === 'function',
			hasFocus: typeof win.focus === 'function',
			hasPostMessage: typeof win.postMessage === 'function',
		};

		win.blur();
		win.focus();
		win.postMessage('ping', 'https://other.origin');

		const blocked = {
			readDocument: captureSec(() => win.document),
			readEval: captureSec(() => win.eval),
			readFoo: captureSec(() => win.foo),
			writeFoo: captureSec(() => { win.foo = 1; }),
			inDocument: captureSec(() => ('document' in win)),
			objectKeys: captureSec(() => Object.keys(win)),
			defineProp: captureSec(() => Object.defineProperty(win, 'x', { value: 1 })),
			deleteProp: captureSec(() => delete win.x),
		};

		win.location.href = 'https://other.origin/next';
		const afterHrefSet = iframe.getAttribute('src');
		win.location.replace('https://other.origin/replaced');
		const afterReplace = iframe.getAttribute('src');

		const locationBlocked = {
			hrefGet: captureSec(() => win.location.href),
			pathnameGet: captureSec(() => win.location.pathname),
			objectKeys: captureSec(() => Object.keys(win.location)),
		};

		win.close();
		const closedAfterClose = win.closed;

		return JSON.stringify({
			allowed,
			blocked,
			afterHrefSet,
			afterReplace,
			locationBlocked,
			closedAfterClose,
		});
	})()`);

	await new Promise((r) => setTimeout(r, 15));
	const asyncResolvedOk = await frame.eval('Boolean(window.__asyncResolvedOk)');

	const res = JSON.parse(syncResultJson);
	assert.equal(asyncResolvedOk, true);
	assert.deepEqual(res.allowed, {
		selfWindow: true,
		selfRef: true,
		framesRef: true,
		parentIsParent: true,
		topIsTop: true,
		openerIsNull: true,
		lengthIsZero: true,
		closedIsFalse: true,
		thenIsUndefined: true,
		hasLocation: true,
		hasBlur: true,
		hasClose: true,
		hasFocus: true,
		hasPostMessage: true,
	});
	for (const [label, err] of Object.entries(res.blocked)) {
		assert.deepEqual(
			err,
			{ name: 'SecurityError', code: 18 },
			`Expected SecurityError for ${label}`,
		);
	}
	assert.equal(res.afterHrefSet, 'https://other.origin/next');
	assert.equal(res.afterReplace, 'https://other.origin/replaced');
	for (const [label, err] of Object.entries(res.locationBlocked)) {
		assert.deepEqual(
			err,
			{ name: 'SecurityError', code: 18 },
			`Expected SecurityError for location.${label}`,
		);
	}
	assert.equal(res.closedAfterClose, true);

	frame.dispose();
});

test('iframe.contentWindow and iframe.contentDocument inside ShadowFrame (same-origin, cross-origin, sandboxed)', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		tabId: 'shadow-iframe-compat',
		url: 'https://site.example/main',
		hostDocument: hostDoc,
		inProcess: true,
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<iframe id="f-blank"></iframe>
				<iframe id="f-srcdoc" srcdoc="<div id='sd-msg'>from-srcdoc</div>"></iframe>
				<iframe id="f-same" src="https://site.example/child"></iframe>
				<iframe id="f-cross" src="https://other.origin/embed"></iframe>
				<iframe id="f-sandbox-opaque" sandbox="" srcdoc="<p id='opaque-p'>blocked</p>"></iframe>
				<iframe id="f-sandbox-same" sandbox="allow-same-origin allow-scripts" srcdoc="<p id='allowed-p'>ok</p>"></iframe>
				<iframe id="f-post-child"></iframe>
			</body>
		</html>`,
		'https://site.example/main',
	);

	const syncJson = await frame.eval(`(() => {
		const checkSameOriginFrame = (id) => {
			const el = document.getElementById(id);
			const cd = el.contentDocument;
			const cw = el.contentWindow;
			const basic = {
				docNotNull: cd !== null,
				winNotNull: cw !== null,
				winDocMatches: cw.document === cd,
				parentMatches: cw.parent === window,
				topMatches: cw.top === window,
				frameElementMatches: cw.frameElement === el,
			};
			cd.write('<p id="inside">hi</p>');
			const insideText = cd.getElementById('inside')?.textContent ?? null;
			const created = cd.createElement('span');
			created.id = 'created-span';
			created.textContent = 'created';
			cd.body.appendChild(created);
			const createdText = cd.getElementById('created-span')?.textContent ?? null;
			return { ...basic, insideText, createdText };
		};

		const blankRes = checkSameOriginFrame('f-blank');
		const srcdocEl = document.getElementById('f-srcdoc');
		const srcdocInitial = srcdocEl.contentDocument.getElementById('sd-msg')?.textContent ?? null;
		const srcdocRes = checkSameOriginFrame('f-srcdoc');
		const sameSrcRes = checkSameOriginFrame('f-same');

		// Cross-origin iframe checks
		const crossEl = document.getElementById('f-cross');
		let crossDocErr = null;
		try {
			void crossEl.contentWindow.document;
		} catch (err) {
			crossDocErr = { name: err?.name ?? null, code: err?.code ?? null };
		}
		crossEl.contentWindow.postMessage('ping', 'https://other.origin');

		// Sandboxed opaque vs allow-same-origin
		const opaqueEl = document.getElementById('f-sandbox-opaque');
		let opaqueDocErr = null;
		try {
			void opaqueEl.contentWindow.document;
		} catch (err) {
			opaqueDocErr = { name: err?.name ?? null, code: err?.code ?? null };
		}

		const allowedSbEl = document.getElementById('f-sandbox-same');
		const allowedSbInitial = allowedSbEl.contentDocument?.getElementById('allowed-p')?.textContent ?? null;
		const allowedSbRes = checkSameOriginFrame('f-sandbox-same');

		// Parent <-> child MessageEvent delivery across cross-origin boundary
		window.__childMessages = [];
		window.__parentMessages = [];
		const postChildEl = document.getElementById('f-post-child');
		postChildEl.contentWindow.addEventListener('message', (ev) => {
			window.__childMessages.push({
				data: ev.data,
				origin: ev.origin,
				sourceIsParent: ev.source === window,
			});
			ev.source.postMessage('pong-from-child', '*');
		});
		window.addEventListener('message', (ev) => {
			window.__parentMessages.push({
				data: ev.data,
				origin: ev.origin,
			});
		});
		// Transition child iframe to opaque cross-origin sandbox before posting.
		postChildEl.setAttribute('sandbox', '');
		const postChildDocIsNullAfterSandbox = postChildEl.contentDocument === null;
		let postChildDocErr = null;
		try {
			void postChildEl.contentWindow.document;
		} catch (err) {
			postChildDocErr = { name: err?.name ?? null, code: err?.code ?? null };
		}
		postChildEl.contentWindow.postMessage('ping', '*');

		return JSON.stringify({
			blankRes,
			srcdocInitial,
			srcdocRes,
			sameSrcRes,
			crossContentDocumentIsNull: crossEl.contentDocument === null,
			crossContentWindowNotNull: crossEl.contentWindow !== null,
			crossDocErr,
			opaqueContentDocumentIsNull: opaqueEl.contentDocument === null,
			opaqueContentWindowNotNull: opaqueEl.contentWindow !== null,
			opaqueDocErr,
			allowedSbInitial,
			allowedSbRes,
			postChildDocIsNullAfterSandbox,
			postChildDocErr,
		});
	})()`);

	await new Promise((r) => setTimeout(r, 20));
	const msgJson = await frame.eval(
		'JSON.stringify({ child: window.__childMessages, parent: window.__parentMessages })',
	);

	const res = JSON.parse(syncJson);
	for (const [label, r] of [
		['about:blank', res.blankRes],
		['srcdoc', res.srcdocRes],
		['same-origin src', res.sameSrcRes],
		['sandbox allow-same-origin', res.allowedSbRes],
	]) {
		assert.deepEqual(
			r,
			{
				docNotNull: true,
				winNotNull: true,
				winDocMatches: true,
				parentMatches: true,
				topMatches: true,
				frameElementMatches: true,
				insideText: 'hi',
				createdText: 'created',
			},
			`Same-origin checks failed for ${label}`,
		);
	}
	assert.equal(res.srcdocInitial, 'from-srcdoc');
	assert.equal(res.allowedSbInitial, 'ok');

	assert.equal(res.crossContentDocumentIsNull, true);
	assert.equal(res.crossContentWindowNotNull, true);
	assert.deepEqual(res.crossDocErr, { name: 'SecurityError', code: 18 });

	assert.equal(res.opaqueContentDocumentIsNull, true);
	assert.equal(res.opaqueContentWindowNotNull, true);
	assert.deepEqual(res.opaqueDocErr, { name: 'SecurityError', code: 18 });

	assert.equal(res.postChildDocIsNullAfterSandbox, true);
	assert.deepEqual(res.postChildDocErr, { name: 'SecurityError', code: 18 });

	const msgs = JSON.parse(msgJson);
	assert.deepEqual(msgs.child, [
		{
			data: 'ping',
			origin: 'https://site.example',
			sourceIsParent: true,
		},
	]);
	assert.deepEqual(msgs.parent, [
		{
			data: 'pong-from-child',
			origin: 'https://site.example',
		},
	]);

	assert.equal(hostDoc.createdTags.includes('iframe'), false);
	frame.dispose();
});

test('window.open, opener, closed, close(), frames, length, named/indexed frame slots, and onOpen', async () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const openRequests = [];

	const frame = createShadowFrame(container, {
		tabId: 'shadow-window-open-frames',
		url: 'https://site.example/app',
		hostDocument: hostDoc,
		inProcess: true,
		onOpen: (req) => openRequests.push(req),
	});

	frame.loadHTML(
		`<!doctype html>
		<html>
			<body>
				<iframe id="first" src="https://site.example/one"></iframe>
				<iframe id="ad" name="adSlot" src="https://ads.example/unit"></iframe>
			</body>
		</html>`,
		'https://site.example/app',
	);

	const resultJson = await frame.eval(`(() => {
		const noopenerPopup = window.open('https://site.example/popup', 'myWin', 'noopener');

		const sameChild = window.open('https://site.example/sub', 'subWin');
		const sameChildOpenerMatches = sameChild.opener === window;
		const sameChildInitiallyOpen = sameChild.closed === false;
		const sameChildHasDoc = Boolean(sameChild.document);
		sameChild.close();
		const sameChildAfterClose = sameChild.closed === true;

		const crossChild = window.open('https://third.party/auth', '_blank');
		const crossChildOpenerMatches = crossChild.opener === window;
		const crossChildInitiallyOpen = crossChild.closed === false;
		let crossDocErr = null;
		try {
			void crossChild.document;
		} catch (err) {
			crossDocErr = { name: err?.name ?? null, code: err?.code ?? null };
		}
		crossChild.location.replace('https://third.party/callback');
		crossChild.close();
		const crossChildAfterClose = crossChild.closed === true;

		const framesSelf = window.frames === window;
		const initialLength = window.length;
		const firstIframe = document.getElementById('first');
		const adIframe = document.getElementById('ad');
		const slot0Matches = window[0] === firstIframe.contentWindow;
		const namedSlotMatches = window['adSlot'] === adIframe.contentWindow;

		adIframe.remove();
		const lengthAfterRemove = window.length;
		const namedSlotAfterRemove = window['adSlot'];

		return JSON.stringify({
			noopenerIsNull: noopenerPopup === null,
			sameChildOpenerMatches,
			sameChildInitiallyOpen,
			sameChildHasDoc,
			sameChildAfterClose,
			crossChildOpenerMatches,
			crossChildInitiallyOpen,
			crossDocErr,
			crossChildAfterClose,
			framesSelf,
			initialLength,
			slot0Matches,
			namedSlotMatches,
			lengthAfterRemove,
			namedSlotAfterRemoveIsUndefined: namedSlotAfterRemove === undefined,
		});
	})()`);

	const res = JSON.parse(resultJson);
	assert.equal(res.noopenerIsNull, true);
	assert.equal(res.sameChildOpenerMatches, true);
	assert.equal(res.sameChildInitiallyOpen, true);
	assert.equal(res.sameChildHasDoc, true);
	assert.equal(res.sameChildAfterClose, true);
	assert.equal(res.crossChildOpenerMatches, true);
	assert.equal(res.crossChildInitiallyOpen, true);
	assert.deepEqual(res.crossDocErr, { name: 'SecurityError', code: 18 });
	assert.equal(res.crossChildAfterClose, true);
	assert.equal(res.framesSelf, true);
	assert.equal(res.initialLength, 2);
	assert.equal(res.slot0Matches, true);
	assert.equal(res.namedSlotMatches, true);
	assert.equal(res.lengthAfterRemove, 1);
	assert.equal(res.namedSlotAfterRemoveIsUndefined, true);

	assert.equal(openRequests.length, 3);
	assert.deepEqual(openRequests[0], {
		url: 'https://site.example/popup',
		target: 'myWin',
		features: 'noopener',
		noopener: true,
		noreferrer: false,
	});
	assert.deepEqual(openRequests[1], {
		url: 'https://site.example/sub',
		target: 'subWin',
		features: '',
		noopener: false,
		noreferrer: false,
	});
	assert.deepEqual(openRequests[2], {
		url: 'https://third.party/auth',
		target: '_blank',
		features: '',
		noopener: false,
		noreferrer: false,
	});

	frame.dispose();
});

test('coalesceMutationBatch: collapses redundant attribute and text writes while preserving structural barriers', () => {
	const batch = [];
	for (let i = 0; i < 100; i++) {
		batch.push({
			op: MUTATION_OP.SET_ATTR,
			nodeId: 7,
			name: 'data-step',
			value: `v-${i}`,
		});
		batch.push({
			op: MUTATION_OP.SET_TEXT,
			nodeId: 8,
			text: `text-${i}`,
		});
	}

	const collapsed = coalesceMutationBatch(batch);
	assert.equal(collapsed.length, 2);
	assert.deepEqual(collapsed[0], {
		op: MUTATION_OP.SET_ATTR,
		nodeId: 7,
		name: 'data-step',
		value: 'v-99',
	});
	assert.deepEqual(collapsed[1], {
		op: MUTATION_OP.SET_TEXT,
		nodeId: 8,
		text: 'text-99',
	});

	// SET_ATTR followed by REMOVE_ATTR on same attribute collapses to REMOVE_ATTR.
	const attrToRemove = coalesceMutationBatch([
		{ op: MUTATION_OP.SET_ATTR, nodeId: 12, name: 'hidden', value: 'true' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 12, name: 'hidden', value: '1' },
		{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 12, name: 'hidden' },
	]);
	assert.deepEqual(attrToRemove, [
		{ op: MUTATION_OP.REMOVE_ATTR, nodeId: 12, name: 'hidden' },
	]);

	// Structural ops (APPEND / REMOVE) flush the prior non-structural run so relative order stays exact.
	const withBarriers = coalesceMutationBatch([
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'before-1' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'before-2' },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 20 },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'mid-1' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'mid-2' },
		{ op: MUTATION_OP.REMOVE, parentId: 1, childId: 20 },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'after-1' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'after-2' },
	]);

	assert.deepEqual(withBarriers, [
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'before-2' },
		{ op: MUTATION_OP.APPEND, parentId: 1, childId: 20 },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'mid-2' },
		{ op: MUTATION_OP.REMOVE, parentId: 1, childId: 20 },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 20, name: 'title', value: 'after-2' },
	]);
});

test('ViewportHost default WeakMap mapping emits zero data-stomp-nid attributes and resolves exact nodeId on click and input', () => {
	const hostDoc = createFakeHostDocument();
	const container = hostDoc.createElement('div');
	const forwarded = [];

	const viewport = new ViewportHost(container, {
		instanceId: 'v-1',
		onEvent: (ev) => forwarded.push(ev),
	});

	viewport.enqueue([
		{ op: MUTATION_OP.CREATE_EL, nodeId: 101, tagName: 'div' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 102, tagName: 'button' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 102, name: 'id', value: 'go-btn' },
		{ op: MUTATION_OP.CREATE_EL, nodeId: 103, tagName: 'input' },
		{ op: MUTATION_OP.SET_ATTR, nodeId: 103, name: 'id', value: 'name-in' },
		{ op: MUTATION_OP.APPEND, parentId: 0, childId: 101 },
		{ op: MUTATION_OP.APPEND, parentId: 101, childId: 102 },
		{ op: MUTATION_OP.APPEND, parentId: 101, childId: 103 },
	]);
	viewport.flush();

	const shadowRoot = container._closedShadow;
	assert.ok(shadowRoot);
	const allElements = collectHostElements(shadowRoot);
	assert.ok(allElements.length >= 4);
	for (const el of allElements) {
		assert.equal(el.getAttribute('data-stomp-nid'), null);
	}

	const btnEl = findHostNodeByAttr(shadowRoot, 'id', 'go-btn');
	const inputEl = findHostNodeByAttr(shadowRoot, 'id', 'name-in');
	assert.ok(btnEl);
	assert.ok(inputEl);
	assert.equal(btnEl.getAttribute('data-stomp-nid'), null);
	assert.equal(inputEl.getAttribute('data-stomp-nid'), null);

	btnEl.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
	inputEl.value = 'vida';
	inputEl.dispatchEvent({ type: 'input', bubbles: true, cancelable: false });

	assert.equal(forwarded.length, 2);
	assert.equal(forwarded[0].type, 'click');
	assert.equal(forwarded[0].nodeId, 102);
	assert.equal(forwarded[1].type, 'input');
	assert.equal(forwarded[1].nodeId, 103);
	assert.equal(forwarded[1].value, 'vida');

	viewport.dispose();
});
