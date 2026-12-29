import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import * as esbuild from 'esbuild';

let devtools;

before(async () => {
	const entry = fileURLToPath(
		new URL('../../src/devtools/index.ts', import.meta.url),
	);
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	devtools = await import(dataUrl);
});

function createFakeElement(tag, attrs = {}, children = []) {
	const node = {
		nodeType: 1,
		nodeName: tag.toUpperCase(),
		localName: tag.toLowerCase(),
		attributes: { ...attrs },
		childNodes: [],
		parentNode: null,
		getAttribute(name) {
			return Object.prototype.hasOwnProperty.call(this.attributes, name)
				? this.attributes[name]
				: null;
		},
		setAttribute(name, value) {
			this.attributes[name] = String(value);
		},
		removeAttribute(name) {
			delete this.attributes[name];
		},
		appendChild(child) {
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		},
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		},
	};
	for (const child of children) {
		node.appendChild(child);
	}
	return node;
}

function createFakeText(text) {
	return {
		nodeType: 3,
		nodeName: '#text',
		nodeValue: text,
		textContent: text,
		childNodes: [],
		parentNode: null,
	};
}

function createMockDocument() {
	const listeners = new Set();
	const title = createFakeElement(
		'h1',
		{ id: 'hero', class: 'title primary' },
		[createFakeText('Hello Stomp')],
	);
	const itemA = createFakeElement('li', { class: 'item', 'data-idx': '1' }, [
		createFakeText('One'),
	]);
	const itemB = createFakeElement('li', { class: 'item', 'data-idx': '2' }, [
		createFakeText('Two'),
	]);
	const list = createFakeElement('ul', { id: 'list' }, [itemA, itemB]);
	const body = createFakeElement('body', { style: 'margin: 0px;' }, [
		title,
		list,
	]);
	const html = createFakeElement('html', {}, [body]);
	const root = {
		nodeType: 9,
		nodeName: '#document',
		childNodes: [html],
		parentNode: null,
	};
	html.parentNode = root;

	const sheets = [
		{
			styleSheetId: 'sheet-1',
			sourceURL: 'https://example.test/app.css',
			origin: 'regular',
			text: '.title { color: rebeccapurple; font-size: 24px; }\n#hero { font-weight: bold; }',
		},
	];

	const emit = (ev) => {
		for (const fn of listeners) fn(ev);
	};

	return {
		documentURL: 'https://example.test/',
		baseURL: 'https://example.test/',
		root,
		body,
		title,
		list,
		itemA,
		itemB,
		sheets,
		listeners,
		emit,
		getStyleSheets() {
			return sheets;
		},
		setStyleSheetText(styleSheetId, text) {
			const sheet = sheets.find((s) => s.styleSheetId === styleSheetId);
			if (sheet) sheet.text = text;
		},
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
	};
}

function createMockWebSocket() {
	const listeners = { message: new Set(), close: new Set() };
	const sent = [];
	return {
		readyState: 1,
		sent,
		listeners,
		send(data) {
			sent.push(data);
		},
		addEventListener(type, fn) {
			listeners[type]?.add(fn);
		},
		removeEventListener(type, fn) {
			listeners[type]?.delete(fn);
		},
		receiveFromClient(payload) {
			const data =
				typeof payload === 'string' ? payload : JSON.stringify(payload);
			for (const fn of listeners.message) fn({ data });
		},
		close() {
			this.readyState = 3;
			for (const fn of listeners.close) fn({});
		},
	};
}

describe('Stomp CDPBridge core', () => {
	test('routes JSON-RPC 2.0 requests, preserves IDs, and reports protocol errors', async () => {
		const bridge = new devtools.CDPBridge();
		bridge.registerDomain('Echo', {
			ping: (params) => ({ pong: params.value ?? true }),
			fail: () => {
				throw new devtools.CDPProtocolError(
					devtools.CDP_ERROR_CODES.INVALID_PARAMS,
					'bad input',
					{ field: 'x' },
				);
			},
		});

		const okNum = await bridge.dispatch({
			id: 7,
			method: 'Echo.ping',
			params: { value: 'hello' },
		});
		assert.deepEqual(okNum, {
			jsonrpc: '2.0',
			id: 7,
			result: { pong: 'hello' },
		});

		const okStr = await bridge.dispatch({
			id: 'req-abc',
			method: 'Echo.ping',
		});
		assert.equal(okStr.id, 'req-abc');
		assert.deepEqual(okStr.result, { pong: true });

		const badParams = await bridge.dispatch({ id: 8, method: 'Echo.fail' });
		assert.equal(badParams.error.code, devtools.CDP_ERROR_CODES.INVALID_PARAMS);
		assert.equal(badParams.error.message, 'bad input');
		assert.deepEqual(badParams.error.data, { field: 'x' });

		const missing = await bridge.dispatch({ id: 9, method: 'NoSuch.cmd' });
		assert.equal(missing.error.code, devtools.CDP_ERROR_CODES.METHOD_NOT_FOUND);

		const parseErr = await bridge.handleRawMessage('{not-valid-json');
		assert.equal(parseErr.error.code, devtools.CDP_ERROR_CODES.PARSE_ERROR);

		bridge.dispose();
	});

	test('multiplexes targets and sessions via Target.*', async () => {
		const bridge = new devtools.CDPBridge();
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		await bridge.dispatch({
			id: 1,
			method: 'Target.setDiscoverTargets',
			params: { discover: true },
		});

		bridge.registerTarget({
			targetId: 'page-1',
			type: 'page',
			title: 'Page One',
			url: 'https://one.test/',
			domains: {
				Custom: {
					who: () => ({ who: 'page-1' }),
				},
			},
		});
		bridge.registerTarget({
			targetId: 'worker-1',
			type: 'worker',
			title: 'Worker One',
			url: 'https://one.test/worker.js',
			domains: {
				Custom: {
					who: () => ({ who: 'worker-1' }),
				},
			},
		});

		const targetsRes = await bridge.dispatch({
			id: 2,
			method: 'Target.getTargets',
		});
		assert.equal(targetsRes.result.targetInfos.length, 2);

		const attach1 = await bridge.dispatch({
			id: 3,
			method: 'Target.attachToTarget',
			params: { targetId: 'page-1' },
		});
		const attach2 = await bridge.dispatch({
			id: 4,
			method: 'Target.attachToTarget',
			params: { targetId: 'worker-1' },
		});

		const r1 = await bridge.dispatch({
			id: 5,
			sessionId: attach1.result.sessionId,
			method: 'Custom.who',
		});
		const r2 = await bridge.dispatch({
			id: 6,
			sessionId: attach2.result.sessionId,
			method: 'Custom.who',
		});
		assert.equal(r1.result.who, 'page-1');
		assert.equal(r1.sessionId, attach1.result.sessionId);
		assert.equal(r2.result.who, 'worker-1');
		assert.equal(r2.sessionId, attach2.result.sessionId);

		await bridge.dispatch({
			id: 7,
			method: 'Target.detachFromTarget',
			params: { sessionId: attach1.result.sessionId },
		});
		const afterDetach = await bridge.dispatch({
			id: 8,
			sessionId: attach1.result.sessionId,
			method: 'Custom.who',
		});
		assert.equal(
			afterDetach.error.code,
			devtools.CDP_ERROR_CODES.SESSION_NOT_FOUND,
		);

		assert.ok(events.some((e) => e.method === 'Target.targetCreated'));
		assert.ok(events.some((e) => e.method === 'Target.attachedToTarget'));
		assert.ok(events.some((e) => e.method === 'Target.detachedFromTarget'));

		bridge.dispose();
	});

	test('attaches and detaches MessagePort and WebSocket transports cleanly', async () => {
		const bridge = new devtools.CDPBridge();
		bridge.registerDomain('Ping', {
			echo: (p) => ({ msg: p.msg }),
		});

		// MessagePort transport
		const { port1, port2 } = new MessageChannel();
		const detachPort = bridge.attachMessagePort(port1);
		const portReply = new Promise((resolve) => {
			port2.once('message', resolve);
		});
		port2.postMessage({
			id: 101,
			method: 'Ping.echo',
			params: { msg: 'port' },
		});
		const receivedPort = await portReply;
		assert.equal(receivedPort.id, 101);
		assert.deepEqual(receivedPort.result, { msg: 'port' });

		// WebSocket transport
		const ws = createMockWebSocket();
		const detachWs = bridge.attachWebSocket(ws);
		assert.equal(ws.listeners.message.size, 1);

		ws.receiveFromClient({
			id: 202,
			method: 'Ping.echo',
			params: { msg: 'ws' },
		});
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(ws.sent.length, 1);
		const wsResp = JSON.parse(ws.sent[0]);
		assert.equal(wsResp.id, 202);
		assert.deepEqual(wsResp.result, { msg: 'ws' });

		// Event broadcast hits both transports
		const portEventPromise = new Promise((resolve) => {
			port2.once('message', resolve);
		});
		bridge.emitEvent('Ping.tick', { n: 1 });
		const portEvent = await portEventPromise;
		assert.equal(portEvent.method, 'Ping.tick');
		assert.equal(ws.sent.length, 2);
		assert.equal(JSON.parse(ws.sent[1]).method, 'Ping.tick');

		detachPort();
		detachWs();
		assert.equal(ws.listeners.message.size, 0);
		assert.equal(ws.listeners.close.size, 0);

		port1.close();
		port2.close();
		bridge.dispose();
	});
});

describe('DOM and CSS domains', () => {
	test('supports DOM queries, mutations, live events, and CSS inspection/edits', async () => {
		const doc = createMockDocument();
		const bundle = devtools.createStompCDPBridge({ document: doc });
		const { bridge } = bundle;
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		await bridge.dispatch({ id: 1, method: 'DOM.enable' });
		await bridge.dispatch({ id: 2, method: 'CSS.enable' });
		assert.ok(events.some((e) => e.method === 'CSS.styleSheetAdded'));

		const docRes = await bridge.dispatch({
			id: 3,
			method: 'DOM.getDocument',
			params: { depth: -1 },
		});
		const rootId = docRes.result.root.nodeId;
		assert.equal(docRes.result.root.nodeName, '#document');

		const heroRes = await bridge.dispatch({
			id: 4,
			method: 'DOM.querySelector',
			params: { nodeId: rootId, selector: '#hero' },
		});
		const heroId = heroRes.result.nodeId;
		assert.ok(heroId > 0);

		const itemsRes = await bridge.dispatch({
			id: 5,
			method: 'DOM.querySelectorAll',
			params: { nodeId: rootId, selector: '.item' },
		});
		assert.equal(itemsRes.result.nodeIds.length, 2);

		const outerRes = await bridge.dispatch({
			id: 6,
			method: 'DOM.getOuterHTML',
			params: { nodeId: heroId },
		});
		assert.equal(
			outerRes.result.outerHTML,
			'<h1 id="hero" class="title primary">Hello Stomp</h1>',
		);

		await bridge.dispatch({
			id: 7,
			method: 'DOM.setAttributeValue',
			params: { nodeId: heroId, name: 'data-state', value: 'active' },
		});
		assert.equal(doc.title.getAttribute('data-state'), 'active');

		// Push live DOM events through adapter subscription
		const itemC = createFakeElement('li', { class: 'item' }, [
			createFakeText('Three'),
		]);
		doc.list.appendChild(itemC);
		doc.emit({
			type: 'childNodeInserted',
			parentNode: doc.list,
			previousNode: doc.itemB,
			node: itemC,
		});
		doc.emit({ type: 'documentUpdated' });
		assert.ok(events.some((e) => e.method === 'DOM.childNodeInserted'));
		assert.ok(events.some((e) => e.method === 'DOM.documentUpdated'));

		// CSS matched styles & computed styles
		const matched = await bridge.dispatch({
			id: 8,
			method: 'CSS.getMatchedStylesForNode',
			params: { nodeId: heroId },
		});
		assert.equal(matched.result.matchedCSSRules.length, 2);

		const computed = await bridge.dispatch({
			id: 9,
			method: 'CSS.getComputedStyleForNode',
			params: { nodeId: heroId },
		});
		const computedMap = Object.fromEntries(
			computed.result.computedStyle.map((p) => [p.name, p.value]),
		);
		assert.equal(computedMap.color, 'rebeccapurple');
		assert.equal(computedMap['font-weight'], 'bold');

		// CSS stylesheet read and edit
		const textBefore = await bridge.dispatch({
			id: 10,
			method: 'CSS.getStyleSheetText',
			params: { styleSheetId: 'sheet-1' },
		});
		assert.ok(textBefore.result.text.includes('rebeccapurple'));

		await bridge.dispatch({
			id: 11,
			method: 'CSS.setStyleTexts',
			params: {
				edits: [
					{
						styleSheetId: 'sheet-1',
						range: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 51 },
						text: '.title { color: crimson; font-size: 28px; }',
					},
				],
			},
		});
		const textAfter = await bridge.dispatch({
			id: 12,
			method: 'CSS.getStyleSheetText',
			params: { styleSheetId: 'sheet-1' },
		});
		assert.ok(textAfter.result.text.includes('crimson'));
		assert.ok(events.some((e) => e.method === 'CSS.styleSheetChanged'));

		// Remove node
		const firstItemId = itemsRes.result.nodeIds[0];
		await bridge.dispatch({
			id: 13,
			method: 'DOM.removeNode',
			params: { nodeId: firstItemId },
		});
		assert.equal(doc.list.childNodes.length, 2);

		bundle.dispose();
		assert.equal(doc.listeners.size, 0);
	});
});

describe('Network, Runtime, Page, and Storage domains', () => {
	test('streams holyWisp network events, evaluates in realm, navigates page, and manages storage', async () => {
		const netListeners = new Set();
		const consoleListeners = new Set();
		const exceptionListeners = new Set();
		const bodies = new Map([
			['req-1', { body: '{"ok":true}', base64Encoded: false }],
		]);
		const cookies = [
			{ name: 'sid', value: 'abc', domain: 'example.test', path: '/' },
		];
		const clearedOrigins = [];
		let currentUrl = 'https://example.test/start';
		let reloadCount = 0;

		const bundle = devtools.createStompCDPBridge({
			network: {
				getResponseBody: (id) => bodies.get(id) ?? null,
				subscribe: (fn) => {
					netListeners.add(fn);
					return () => netListeners.delete(fn);
				},
			},
			realm: {
				evaluate: (expr) => {
					if (expr === 'throwBoom()') {
						throw new Error('boom from realm');
					}
					if (expr === 'asyncAnswer()') {
						return Promise.resolve({ answer: 42 });
					}
					if (expr === 'inspectObj') {
						return { alpha: 1, beta: 'two' };
					}
					return 2 + 2;
				},
				subscribeConsole: (fn) => {
					consoleListeners.add(fn);
					return () => consoleListeners.delete(fn);
				},
				subscribeException: (fn) => {
					exceptionListeners.add(fn);
					return () => exceptionListeners.delete(fn);
				},
			},
			page: {
				navigate: (url) => {
					currentUrl = url;
					return { frameId: 'frame-main', loaderId: 'loader-2' };
				},
				reload: () => {
					reloadCount++;
				},
				getFrameTree: () => ({
					frame: {
						id: 'frame-main',
						url: currentUrl,
						securityOrigin: 'https://example.test',
						mimeType: 'text/html',
					},
					childFrames: [],
				}),
			},
			storage: {
				getCookies: () => [...cookies],
				setCookie: (cookie) => {
					cookies.push(cookie);
					return true;
				},
				clearDataForOrigin: (origin, types) => {
					clearedOrigins.push({ origin, types });
				},
			},
		});

		const { bridge } = bundle;
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		// Network with holyWisp metadata
		await bridge.dispatch({ id: 1, method: 'Network.enable' });
		const hwMeta = {
			transport: 'holywisp',
			streamId: 19,
			wispVersion: 2,
			muxChannel: 'wt-0',
			remoteAddress: '91.199.82.174:443',
		};
		for (const fn of netListeners) {
			fn({
				type: 'requestWillBeSent',
				requestId: 'req-1',
				url: 'https://example.test/api',
				method: 'GET',
				holyWisp: hwMeta,
			});
			fn({
				type: 'responseReceived',
				requestId: 'req-1',
				url: 'https://example.test/api',
				status: 200,
				statusText: 'OK',
				mimeType: 'application/json',
				holyWisp: hwMeta,
			});
			fn({
				type: 'loadingFinished',
				requestId: 'req-1',
				encodedDataLength: 11,
				holyWisp: hwMeta,
			});
			fn({
				type: 'loadingFailed',
				requestId: 'req-2',
				errorText: 'net::ERR_CONNECTION_RESET',
				holyWisp: { transport: 'holywisp', streamId: 20 },
			});
		}

		const respEv = events.find((e) => e.method === 'Network.responseReceived');
		assert.equal(respEv.params.holyWisp.transport, 'holywisp');
		assert.equal(respEv.params.holyWisp.streamId, 19);
		assert.ok(events.some((e) => e.method === 'Network.loadingFinished'));
		assert.ok(events.some((e) => e.method === 'Network.loadingFailed'));

		const bodyRes = await bridge.dispatch({
			id: 2,
			method: 'Network.getResponseBody',
			params: { requestId: 'req-1' },
		});
		assert.deepEqual(bodyRes.result, {
			body: '{"ok":true}',
			base64Encoded: false,
		});

		// Runtime evaluate, awaitPromise, getProperties, console, exception
		await bridge.dispatch({ id: 3, method: 'Runtime.enable' });
		const evalNum = await bridge.dispatch({
			id: 4,
			method: 'Runtime.evaluate',
			params: { expression: '2 + 2' },
		});
		assert.equal(evalNum.result.result.value, 4);

		const evalAsync = await bridge.dispatch({
			id: 5,
			method: 'Runtime.evaluate',
			params: {
				expression: 'asyncAnswer()',
				awaitPromise: true,
				returnByValue: true,
			},
		});
		assert.deepEqual(evalAsync.result.result.value, { answer: 42 });

		const evalObj = await bridge.dispatch({
			id: 6,
			method: 'Runtime.evaluate',
			params: { expression: 'inspectObj' },
		});
		const objectId = evalObj.result.result.objectId;
		assert.ok(objectId);

		const propsRes = await bridge.dispatch({
			id: 7,
			method: 'Runtime.getProperties',
			params: { objectId, ownProperties: true },
		});
		const propNames = propsRes.result.result.map((p) => p.name);
		assert.deepEqual(propNames.sort(), ['alpha', 'beta']);

		const evalErr = await bridge.dispatch({
			id: 8,
			method: 'Runtime.evaluate',
			params: { expression: 'throwBoom()' },
		});
		assert.ok(evalErr.result.exceptionDetails.text.includes('boom from realm'));
		assert.ok(events.some((e) => e.method === 'Runtime.exceptionThrown'));

		for (const fn of consoleListeners) {
			fn({ type: 'log', args: ['hello', 123] });
		}
		assert.ok(events.some((e) => e.method === 'Runtime.consoleAPICalled'));

		// Page
		await bridge.dispatch({ id: 9, method: 'Page.enable' });
		const navRes = await bridge.dispatch({
			id: 10,
			method: 'Page.navigate',
			params: { url: 'https://example.test/next' },
		});
		assert.equal(navRes.result.frameId, 'frame-main');
		await bridge.dispatch({
			id: 11,
			method: 'Page.reload',
			params: { ignoreCache: true },
		});
		assert.equal(reloadCount, 1);
		const treeRes = await bridge.dispatch({
			id: 12,
			method: 'Page.getFrameTree',
		});
		assert.equal(
			treeRes.result.frameTree.frame.url,
			'https://example.test/next',
		);

		// Storage
		await bridge.dispatch({
			id: 13,
			method: 'Storage.setCookie',
			params: { name: 'theme', value: 'dark', domain: 'example.test' },
		});
		const cookiesRes = await bridge.dispatch({
			id: 14,
			method: 'Storage.getCookies',
		});
		assert.equal(cookiesRes.result.cookies.length, 2);

		await bridge.dispatch({
			id: 15,
			method: 'Storage.clearDataForOrigin',
			params: {
				origin: 'https://example.test',
				storageTypes: 'cookies,local_storage',
			},
		});
		assert.deepEqual(clearedOrigins, [
			{ origin: 'https://example.test', types: 'cookies,local_storage' },
		]);

		bundle.dispose();
		assert.equal(netListeners.size, 0);
		assert.equal(consoleListeners.size, 0);
		assert.equal(exceptionListeners.size, 0);
	});
});

describe('ServiceWorker and Extensions domains', () => {
	test('manages virtual Service Workers and streams fetch interception logs', async () => {
		const swListeners = new Set();
		const actions = [];
		const version = {
			versionId: 'ver-1',
			registrationId: 'reg-1',
			scriptURL: 'https://app.test/sw.js',
			runningStatus: 'running',
			status: 'activated',
			controlledClients: ['client-1'],
		};
		const registrations = [
			{
				registrationId: 'reg-1',
				scopeURL: 'https://app.test/',
				updateViaCache: 'imports',
				active: version,
				waiting: null,
				installing: null,
			},
		];

		const bundle = devtools.createStompCDPBridge({
			serviceWorkers: {
				listRegistrations: () => registrations,
				unregister: (scopeURL) => actions.push(['unregister', scopeURL]),
				skipWaiting: (scopeURL) => actions.push(['skipWaiting', scopeURL]),
				updateRegistration: (scopeURL) => actions.push(['update', scopeURL]),
				deliverPushMessage: (origin, regId, data) =>
					actions.push(['push', origin, regId, data]),
				subscribe: (fn) => {
					swListeners.add(fn);
					return () => swListeners.delete(fn);
				},
			},
		});

		const { bridge } = bundle;
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		await bridge.dispatch({ id: 1, method: 'ServiceWorker.enable' });
		assert.ok(
			events.some(
				(e) => e.method === 'ServiceWorker.workerRegistrationUpdated',
			),
		);
		assert.ok(
			events.some((e) => e.method === 'ServiceWorker.workerVersionUpdated'),
		);

		const inspectRes = await bridge.dispatch({
			id: 2,
			method: 'ServiceWorker.inspectWorker',
			params: { versionId: 'ver-1' },
		});
		assert.equal(inspectRes.result.targetId, 'sw-ver-1');

		await bridge.dispatch({
			id: 3,
			method: 'ServiceWorker.skipWaiting',
			params: { scopeURL: 'https://app.test/' },
		});
		await bridge.dispatch({
			id: 4,
			method: 'ServiceWorker.updateRegistration',
			params: { scopeURL: 'https://app.test/' },
		});
		await bridge.dispatch({
			id: 5,
			method: 'ServiceWorker.deliverPushMessage',
			params: {
				origin: 'https://app.test',
				registrationId: 'reg-1',
				data: 'ping',
			},
		});
		await bridge.dispatch({
			id: 6,
			method: 'ServiceWorker.unregister',
			params: { scopeURL: 'https://app.test/' },
		});

		assert.deepEqual(actions, [
			['skipWaiting', 'https://app.test/'],
			['update', 'https://app.test/'],
			['push', 'https://app.test', 'reg-1', 'ping'],
			['unregister', 'https://app.test/'],
		]);

		for (const fn of swListeners) {
			fn({
				type: 'fetchIntercepted',
				entry: {
					registrationId: 'reg-1',
					versionId: 'ver-1',
					scopeURL: 'https://app.test/',
					requestId: 'sw-req-1',
					url: 'https://app.test/data.json',
					method: 'GET',
					outcome: 'responded',
					status: 200,
					durationMs: 3,
					timestamp: Date.now(),
				},
			});
		}
		assert.ok(
			events.some((e) => e.method === 'ServiceWorker.fetchIntercepted'),
		);

		const logRes = await bridge.dispatch({
			id: 7,
			method: 'ServiceWorker.getFetchLog',
			params: { limit: 10 },
		});
		assert.equal(logRes.result.entries.length, 1);
		assert.equal(logRes.result.entries[0].outcome, 'responded');

		bundle.dispose();
		assert.equal(swListeners.size, 0);
	});

	test('inspects, toggles, reloads, evaluates, and reads popup/background logs for Extensions.*', async () => {
		const extListeners = new Set();
		const exts = [
			{
				id: 'ext-ublock',
				name: 'uBlock Test',
				version: '1.2.3',
				manifestVersion: 3,
				enabled: true,
				permissions: ['storage', 'declarativeNetRequest'],
				hostPermissions: ['<all_urls>'],
				background: 'service_worker',
				hasAction: true,
			},
		];

		const bundle = devtools.createStompCDPBridge({
			extensions: {
				list: () => exts,
				setEnabled: (id, enabled) => {
					const found = exts.find((e) => e.id === id);
					if (found) found.enabled = enabled;
				},
				reload: (id) => {
					const found = exts.find((e) => e.id === id);
					return { reloaded: true, version: found?.version };
				},
				evaluateInRealm: (_id, expression) => {
					if (expression === 'chrome.runtime.id') return 'ext-ublock';
					return null;
				},
				openPopup: (id) => ({
					extensionId: id,
					opened: true,
					popupUrl: `chrome-extension://${id}/popup.html`,
					width: 360,
					height: 480,
				}),
				subscribe: (fn) => {
					extListeners.add(fn);
					return () => extListeners.delete(fn);
				},
			},
		});

		const { bridge } = bundle;
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		await bridge.dispatch({ id: 1, method: 'Extensions.enable' });

		const listRes = await bridge.dispatch({
			id: 2,
			method: 'Extensions.listExtensions',
		});
		assert.equal(listRes.result.extensions.length, 1);
		assert.equal(listRes.result.extensions[0].id, 'ext-ublock');

		const toggleRes = await bridge.dispatch({
			id: 3,
			method: 'Extensions.setEnabled',
			params: { extensionId: 'ext-ublock', enabled: false },
		});
		assert.equal(toggleRes.result.enabled, false);

		const permsRes = await bridge.dispatch({
			id: 4,
			method: 'Extensions.getPermissions',
			params: { extensionId: 'ext-ublock' },
		});
		assert.deepEqual(permsRes.result.permissions, [
			'storage',
			'declarativeNetRequest',
		]);
		assert.deepEqual(permsRes.result.hostPermissions, ['<all_urls>']);

		const reloadRes = await bridge.dispatch({
			id: 5,
			method: 'Extensions.reloadExtension',
			params: { extensionId: 'ext-ublock' },
		});
		assert.equal(reloadRes.result.reloaded, true);

		const evalRes = await bridge.dispatch({
			id: 6,
			method: 'Extensions.evaluateInExtensionRealm',
			params: {
				extensionId: 'ext-ublock',
				expression: 'chrome.runtime.id',
				context: 'background',
			},
		});
		assert.equal(evalRes.result.result.value, 'ext-ublock');

		const popupRes = await bridge.dispatch({
			id: 7,
			method: 'Extensions.openPopup',
			params: { extensionId: 'ext-ublock' },
		});
		assert.equal(popupRes.result.opened, true);
		assert.equal(
			popupRes.result.popupUrl,
			'chrome-extension://ext-ublock/popup.html',
		);

		for (const fn of extListeners) {
			fn({
				type: 'backgroundLog',
				entry: {
					extensionId: 'ext-ublock',
					level: 'info',
					source: 'background',
					message: 'rules loaded',
					timestamp: Date.now(),
				},
			});
		}
		assert.ok(events.some((e) => e.method === 'Extensions.backgroundLogAdded'));

		const logsRes = await bridge.dispatch({
			id: 8,
			method: 'Extensions.getBackgroundLogs',
			params: { extensionId: 'ext-ublock' },
		});
		assert.equal(logsRes.result.logs.length, 1);
		assert.equal(logsRes.result.logs[0].message, 'rules loaded');

		// Verify clean dispose() prevents further events and dispatch
		bundle.dispose();
		assert.equal(extListeners.size, 0);
		assert.equal(bridge.isDisposed, true);

		const afterDispose = await bridge.dispatch({
			id: 9,
			method: 'Extensions.listExtensions',
		});
		assert.equal(
			afterDispose.error.code,
			devtools.CDP_ERROR_CODES.BRIDGE_DISPOSED,
		);
	});

	test('isolates throwing domain dispose on replace, clears target sessions, and rejects array JSON-RPC frames', async () => {
		const bridge = new devtools.CDPBridge();
		try {
			let oldDisposed = false;
			bridge.registerDomain('Custom', {
				methods: {
					ping: () => ({ ok: 1 }),
				},
				dispose() {
					oldDisposed = true;
					throw new Error('old domain teardown boom');
				},
			});
			bridge.registerDomain('Custom', {
				ping: () => ({ ok: 2 }),
			});
			assert.equal(oldDisposed, true);
			const res = await bridge.dispatch({ id: 1, method: 'Custom.ping' });
			assert.equal(res.result.ok, 2);

			const target = bridge.registerTarget({ type: 'page', title: 't' });
			const sess = bridge.attachToTarget(target.targetId);
			assert.equal(bridge.listSessions().length, 1);
			bridge.unregisterTarget(target.targetId);
			assert.equal(bridge.listSessions().length, 0);
			assert.equal(bridge.detachFromTarget(sess.sessionId), false);

			const arrRes = await bridge.handleRawMessage('[]');
			assert.equal(arrRes.error.code, devtools.CDP_ERROR_CODES.INVALID_REQUEST);
		} finally {
			bridge.dispose();
		}
	});
});
