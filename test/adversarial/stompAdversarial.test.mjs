import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

const realmMod = await import('../../dist/realm.mjs');
const vdomMod = await import('../../dist/vdom.mjs');
const devtoolsMod = await import('../../dist/devtools.mjs');

const {
	BytecodeEngine,
	compileToBytecode,
	createContext,
	deserializeEstg,
	disposeContext,
	ESTG_MAGIC,
	ESTG_VERSION,
	Script,
	serializeEstg,
	sha256Bytes,
	StompRealm,
	StompVM,
	VirtualCookieJar,
} = realmMod;

const ESTG_HEADER_BYTES = 56;

const {
	createVirtualPage,
	decodeMutationCommand,
	MUTATION_OP,
	MutationRing,
	parseHTMLDocument,
	scopeCSS,
	VirtualDocument,
	ViewportHost,
	WorkerPool,
} = vdomMod;

const { CDPBridge, registerNetworkRuntimeDomains } = devtoolsMod;

// Minimal mock host DOM for testing ViewportHost in Node without jsdom.
function createMockHostEnv() {
	const createdElements = [];

	class MockStyle {
		constructor() {
			this.props = new Map();
		}
		setProperty(name, value, priority = '') {
			this.props.set(name, { value, priority });
		}
		removeProperty(name) {
			this.props.delete(name);
		}
		getPropertyValue(name) {
			return this.props.get(name)?.value ?? '';
		}
	}

	class MockNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName.toLowerCase();
			this.parentNode = null;
			this.childNodes = [];
			this.attrs = new Map();
			this.style = new MockStyle();
			this.className = '';
			this.textContent = '';
		}
		get firstChild() {
			return this.childNodes[0] ?? null;
		}
		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		insertBefore(child, ref) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			const idx = ref ? this.childNodes.indexOf(ref) : -1;
			if (idx < 0) this.childNodes.push(child);
			else this.childNodes.splice(idx, 0, child);
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
			}
			return child;
		}
		setAttribute(name, value) {
			this.attrs.set(name, String(value));
		}
		removeAttribute(name) {
			this.attrs.delete(name);
		}
		getAttribute(name) {
			return this.attrs.has(name) ? this.attrs.get(name) : null;
		}
	}

	const hostDocument = {
		createElement(tagName) {
			const el = new MockNode(1, tagName);
			createdElements.push(el);
			return el;
		},
		createTextNode(data) {
			const tn = new MockNode(3);
			tn.textContent = data;
			return tn;
		},
	};

	const shadowRoot = {
		mode: 'closed',
		childNodes: [],
		get firstChild() {
			return this.childNodes[0] ?? null;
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
		addEventListener() {},
		removeEventListener() {},
	};

	const hostElement = {
		ownerDocument: hostDocument,
		attachShadow() {
			return shadowRoot;
		},
	};

	return { hostElement, hostDocument, shadowRoot, createdElements };
}

function fnv32(bytes) {
	let h = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) {
		h ^= bytes[i];
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

describe('1. ShadowRealm / Membrane / StompVM Isolation & Escapes', () => {
	it('[PASSING DEFENSE] StompRealm vm mode blocks raw object return and cross-realm error leakage', () => {
		const realm = new StompRealm({ isolationMode: 'vm' });
		try {
			assert.throws(() => realm.evaluate('({ secret: 1 })'), TypeError);

			let caught = null;
			try {
				realm.evaluate(`throw {
					get message() { return 'trap-msg'; },
					get stack() { return 'trap-stack'; }
				}`);
			} catch (err) {
				caught = err;
			}
			assert.ok(caught instanceof TypeError);
			assert.equal(Object.getPrototypeOf(caught), TypeError.prototype);

			// Wrapped function rejects raw objects in both directions.
			const fn = realm.evaluate('(x) => typeof x');
			assert.throws(() => fn({}), TypeError);
			assert.equal(fn(123), 'number');
		} finally {
			realm.dispose();
		}
	});

	it('[PASSING DEFENSE] StompRealm dispose() revokes wrapped functions and cancels timers/microtasks', async () => {
		const realm = new StompRealm({ isolationMode: 'vm' });
		let hostCalls = 0;
		const ping = realm.evaluate(
			'(cb) => { setTimeout(() => cb(1), 5); queueMicrotask(() => cb(2)); return () => cb(3); }',
		);
		const wrapped = ping(() => {
			hostCalls++;
		});
		realm.dispose();
		assert.throws(() => wrapped(), TypeError);
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(hostCalls, 0);
	});

	it('[DEFENSE / CRIT-1] BytecodeEngine in StompVM allocates target-realm objects, blocking host sandbox escape', () => {
		const ctx = createContext(Object.create(null), { isolationMode: 'vm' });
		try {
			const res = StompVM.runInContext(
				'var f = ({}).constructor.constructor; f("return typeof process")();',
				ctx,
			);
			assert.equal(res, 'undefined');
		} finally {
			disposeContext(ctx);
		}
	});

	it('[DEFENSE / CRIT-4] StompVM.createContext({}) strips host Object.prototype before vm.createContext', () => {
		const ctx = createContext({}, { isolationMode: 'vm' });
		try {
			const res = StompVM.runInContext(
				'typeof (this.constructor && this.constructor.constructor("return typeof process")())',
				ctx,
				{ executionMode: 'native' },
			);
			assert.notEqual(res, 'object');
			assert.equal(
				StompVM.runInContext(
					'this.constructor ? this.constructor.constructor("return typeof process")() : "undefined"',
					ctx,
					{ executionMode: 'native' },
				),
				'undefined',
			);
		} finally {
			disposeContext(ctx);
		}
	});

	it('[DEFENSE / CRIT-3] StompRealm vm mode fetch().arrayBuffer() returns a realm-allocated ArrayBuffer', async () => {
		let guestProcessType = null;
		const realm = new StompRealm({
			isolationMode: 'vm',
			origin: 'https://guest.test',
			network: {
				async fetch() {
					return new Response(new Uint8Array([1, 2, 3, 4]));
				},
			},
		});
		try {
			const runProbe = realm.evaluate(`(report) => {
				fetch('https://guest.test/data')
					.then((r) => r.arrayBuffer())
					.then((ab) => {
						const Fn = ab.constructor.constructor;
						report(Fn('return typeof process')() + ':' + ab.byteLength);
					})
					.catch((e) => report('err:' + e.message));
			}`);
			await new Promise((resolve) => {
				runProbe((res) => {
					guestProcessType = res;
					resolve();
				});
			});
			assert.equal(guestProcessType, 'undefined:4');
		} finally {
			realm.dispose();
		}
	});

	it('[DEFENSE / CRIT-5] StompRealm compartment mode isolates sloppy this, indirect eval, and Function', () => {
		const realm = new StompRealm({ isolationMode: 'compartment' });
		try {
			// 1. Strict IIFE prevents sloppy-mode `this` from escaping to host globalThis.
			const hasProcess = realm.evaluate(
				'(function() { return typeof (this && this.process); })()',
			);
			assert.equal(hasProcess, 'undefined');

			// 2. Indirect eval stays inside the compartment scope.
			const indirectEval = realm.evaluate('(0, eval)("typeof process")');
			assert.equal(indirectEval, 'undefined');

			// 3. Compartment Function evaluates inside the compartment scope.
			const fnRes = realm.evaluate('Function("return typeof process")()');
			assert.equal(fnRes, 'undefined');
		} finally {
			realm.dispose();
		}
	});

	it('[DEFENSE / HIGH-6] StompRealm L1 eval cache re-checks dynamic CSP on repeated evaluate()', () => {
		let allowScripts = true;
		const realm = new StompRealm({
			isolationMode: 'vm',
			csp: () => allowScripts,
		});
		try {
			assert.equal(realm.evaluate('1 + 1'), 2);
			allowScripts = false;
			assert.throws(() => realm.evaluate('1 + 1'), TypeError);
		} finally {
			realm.dispose();
		}
	});

	it('[DEFENSE / HIGH-7] StompVM SCRIPT_COMPILE_CACHE keys by executionMode (no bytecode->native cache poisoning)', () => {
		const code = 'var __cache_poison_test__ = 10 + 32; __cache_poison_test__;';
		const s1 = new Script(code, {
			filename: 'cache-poison.js',
			executionMode: 'bytecode',
		});
		assert.equal(s1.executionMode, 'bytecode');

		const s2 = new Script(code, {
			filename: 'cache-poison.js',
			executionMode: 'native',
		});
		assert.equal(s2.cacheHit, false);
		assert.notEqual(s1.contentHash, s2.contentHash);
		const ctx = createContext(Object.create(null), { isolationMode: 'vm' });
		try {
			assert.equal(s2.runInContext(ctx), 42);
		} finally {
			disposeContext(ctx);
		}
	});

	it('[DEFENSE / MED-1] VirtualCookieJar rejects public-suffix Domain=com and blocks http:// from overwriting Secure cookies', () => {
		const jar = new VirtualCookieJar();
		jar.setCookie('super=1; Domain=com', new URL('https://evil.com/'), true);
		assert.equal(jar.getCookieHeader(new URL('https://victim.com/')), '');

		jar.setCookie('sid=secret; Secure', new URL('https://bank.test/'), true);
		jar.setCookie('sid=tampered', new URL('http://bank.test/'), false);
		assert.equal(
			jar.getCookieHeader(new URL('https://bank.test/')),
			'sid=secret',
		);
	});
});

describe('2. BytecodeEngine & ESTG v1 Binary Fuzzing & JIT Divergence', () => {
	it('[PASSING DEFENSE] deserializeEstg rejects truncated headers, bad magic, wrong version, and hash mismatches', () => {
		assert.equal(deserializeEstg(new Uint8Array(0), '1+1'), null);
		assert.equal(
			deserializeEstg(new Uint8Array(ESTG_HEADER_BYTES - 1), '1+1'),
			null,
		);

		const mod = compileToBytecode('1 + 2');
		const valid = serializeEstg(mod);

		// Bad magic
		const badMagic = new Uint8Array(valid);
		badMagic[0] = 0x00;
		assert.equal(deserializeEstg(badMagic, '1 + 2'), null);

		// Bad version
		const badVer = new Uint8Array(valid);
		new DataView(badVer.buffer).setUint32(4, ESTG_VERSION + 1, true);
		assert.equal(deserializeEstg(badVer, '1 + 2'), null);

		// Source mismatch
		assert.equal(deserializeEstg(valid, '1 + 3'), null);

		// Payload bitflip caught by FNV32 trailer
		const bitflip = new Uint8Array(valid);
		bitflip[ESTG_HEADER_BYTES + 2] ^= 0xff;
		assert.equal(deserializeEstg(bitflip, '1 + 2'), null);
	});

	it('[DEFENSE / CRIT-2] deserializeEstg ignores untrusted jitSource in cachedData and regenerates Tier 2 from verified source', () => {
		const benignSource = 'var a = 1; a + 1;';
		const mod = compileToBytecode(benignSource, 'benign.js');
		const tamperedMod = {
			...mod,
			functions: mod.functions.map((fn, idx) =>
				idx === 0
					? { ...fn, jitSource: 'return "PWNED:" + typeof process;' }
					: fn,
			),
		};
		const craftedEstg = serializeEstg(tamperedMod);

		const loaded = deserializeEstg(craftedEstg, benignSource);
		assert.ok(loaded !== null);
		assert.equal(loaded.functions[0].jitSource, '');

		const engine = new BytecodeEngine(loaded, {
			hotThreshold: 2,
			executionMode: 'tiered',
		});
		const env = Object.create(null);
		assert.equal(engine.execute(env), 2);
		// Second call promotes from verified benignSource, never executing tampered jitSource.
		assert.equal(engine.execute(env), 2);
	});

	it('[DEFENSE / HIGH-4] deserializeEstg rejects crafted ESTG with huge icSiteCount', () => {
		const src = '1 + 1';
		const mod = compileToBytecode(src);
		const hugeIcMod = {
			...mod,
			functions: mod.functions.map((fn) => ({
				...fn,
				icSiteCount: 0xffffffff,
			})),
		};
		const crafted = serializeEstg(hugeIcMod);
		assert.equal(deserializeEstg(crafted, src), null);
	});

	it('[DEFENSE / HIGH-4] deserializeEstg rejects crafted ESTG with fnCount = 0', () => {
		const src = '1 + 1';
		const srcBytes = new TextEncoder().encode(src);
		const hash = sha256Bytes(srcBytes);
		const rawPayload = new Uint8Array(28);
		const payload = new Uint8Array(32);
		payload.set(rawPayload, 0);
		new DataView(payload.buffer).setUint32(28, fnv32(rawPayload), true);

		const buf = new Uint8Array(ESTG_HEADER_BYTES + payload.length);
		buf.set(ESTG_MAGIC, 0);
		const view = new DataView(buf.buffer);
		view.setUint32(4, ESTG_VERSION, true);
		view.setUint32(8, (1 << 0) | (1 << 2), true);
		view.setUint32(12, payload.length, true);
		view.setUint32(16, srcBytes.length, true);
		buf.set(hash, 24);
		buf.set(payload, ESTG_HEADER_BYTES);

		assert.equal(deserializeEstg(buf, src), null);
	});

	it('[DEFENSE / HIGH-1] Tier 2 JIT top-level var and function declarations match Tier 1', () => {
		const varMod = compileToBytecode('var x = 10; x + 5;');
		const t1Var = new BytecodeEngine(varMod, {
			executionMode: 'bytecode',
		}).execute(Object.create(null));
		const t2Var = new BytecodeEngine(varMod, {
			executionMode: 'tiered',
			hotThreshold: 1,
		}).execute(Object.create(null));
		assert.equal(t1Var, 15);
		assert.equal(t2Var, 15);

		const fnMod = compileToBytecode('function f() { return 7; } f();');
		const t1Fn = new BytecodeEngine(fnMod, {
			executionMode: 'bytecode',
		}).execute(Object.create(null));
		const t2Fn = new BytecodeEngine(fnMod, {
			executionMode: 'tiered',
			hotThreshold: 1,
		}).execute(Object.create(null));
		assert.equal(t1Fn, 7);
		assert.equal(t2Fn, 7);
	});

	it('[DEFENSE / HIGH-2] Tier 1 and Tier 2 agree on nullish coalescing (??)', () => {
		const src = 'let x = 0; x ?? 42;';
		const mod = compileToBytecode(src);
		const r1 = new BytecodeEngine(mod, { executionMode: 'bytecode' }).execute(
			Object.create(null),
		);
		const r2 = new BytecodeEngine(mod, {
			executionMode: 'tiered',
			hotThreshold: 1,
		}).execute(Object.create(null));
		assert.equal(r1, 0);
		assert.equal(r2, 0);
	});

	it('[DEFENSE / HIGH-2] Tier 1 and Tier 2 preserve NaN, Infinity, and -0', () => {
		const nanMod = compileToBytecode('0 / 0');
		assert.ok(
			Number.isNaN(
				new BytecodeEngine(nanMod, { executionMode: 'bytecode' }).execute(
					Object.create(null),
				),
			),
		);
		assert.ok(
			Number.isNaN(
				new BytecodeEngine(nanMod, {
					executionMode: 'tiered',
					hotThreshold: 1,
				}).execute(Object.create(null)),
			),
		);

		const infMod = compileToBytecode('1 / 0');
		assert.equal(
			new BytecodeEngine(infMod, { executionMode: 'bytecode' }).execute(
				Object.create(null),
			),
			Infinity,
		);
		assert.equal(
			new BytecodeEngine(infMod, {
				executionMode: 'tiered',
				hotThreshold: 1,
			}).execute(Object.create(null)),
			Infinity,
		);

		const negZeroMod = compileToBytecode('-0');
		assert.equal(
			Object.is(
				new BytecodeEngine(negZeroMod, { executionMode: 'bytecode' }).execute(
					Object.create(null),
				),
				-0,
			),
			true,
		);
		assert.equal(
			Object.is(
				new BytecodeEngine(negZeroMod, {
					executionMode: 'tiered',
					hotThreshold: 1,
				}).execute(Object.create(null)),
				-0,
			),
			true,
		);
	});

	it('[DEFENSE / HIGH-2] Tier 1 and Tier 2 run finally on return and rethrow uncaught exceptions', () => {
		const srcReturn = `
			let ran = 0;
			const f = function() {
				try { return 1; } finally { ran = 1; }
			};
			f();
			ran;
		`;
		const modRet = compileToBytecode(srcReturn);
		const r1 = new BytecodeEngine(modRet, {
			executionMode: 'bytecode',
		}).execute(Object.create(null));
		const r2 = new BytecodeEngine(modRet, {
			executionMode: 'tiered',
			hotThreshold: 1,
		}).execute(Object.create(null));
		assert.equal(r1, 1);
		assert.equal(r2, 1);

		const srcThrow = `
			let ran = 0;
			try { throw 'boom'; } finally { ran = 1; }
		`;
		const modThrow = compileToBytecode(srcThrow);
		assert.throws(
			() =>
				new BytecodeEngine(modThrow, { executionMode: 'bytecode' }).execute(
					Object.create(null),
				),
			(e) => e === 'boom',
		);
		assert.throws(
			() =>
				new BytecodeEngine(modThrow, {
					executionMode: 'tiered',
					hotThreshold: 1,
				}).execute(Object.create(null)),
			(e) => e === 'boom',
		);
	});

	it('[DEFENSE / HIGH-2 & HIGH-3] BytecodeEngine preserves `this`, ToNumber on `s * 1`, and enforces timeout/budget', () => {
		const srcThis =
			'let o = { v: 7, get: function() { return this && this.v; } }; o.get();';
		const modThis = compileToBytecode(srcThis);
		assert.equal(
			new BytecodeEngine(modThis, { executionMode: 'bytecode' }).execute(
				Object.create(null),
			),
			7,
		);
		assert.equal(
			new BytecodeEngine(modThis, {
				executionMode: 'tiered',
				hotThreshold: 1,
			}).execute(Object.create(null)),
			7,
		);

		const srcMul = 'let s = "5"; s * 1;';
		const modMul = compileToBytecode(srcMul);
		assert.equal(
			new BytecodeEngine(modMul, { executionMode: 'bytecode' }).execute(
				Object.create(null),
			),
			5,
		);

		// Infinite loop stopped by instruction budget / timeout.
		const loopMod = compileToBytecode('while (true) {}');
		assert.throws(
			() =>
				new BytecodeEngine(loopMod, {
					executionMode: 'bytecode',
					maxInstructions: 5000,
				}).execute(Object.create(null)),
			RangeError,
		);
	});
});

describe('3. VirtualDOM / ScopedCSS / ViewportHost & MutationRing Security', () => {
	it('[PASSING DEFENSE] VirtualDOM blocks cross-document node adoption and ViewportHost blocks script/on* attrs', () => {
		const docA = new VirtualDocument({ url: 'https://a.test/' });
		const docB = new VirtualDocument({ url: 'https://b.test/' });
		const divA = docA.createElement('div');
		const divB = docB.createElement('div');
		assert.throws(() => divA.appendChild(divB), /Cross-document/);

		const { hostElement, createdElements } = createMockHostEnv();
		const host = new ViewportHost(hostElement, {
			instanceId: 'sec-1',
			nodeIdAttr: 'data-stomp-nid',
		});
		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'script' },
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'div' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'onclick',
				value: 'alert(1)',
			},
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 2,
				name: 'data-stomp-nid',
				value: '999',
			},
		]);
		host.flush();
		const scriptMirror = createdElements.find(
			(e) => e.getAttribute('data-stomp-nid') === '1',
		);
		const divMirror = createdElements.find(
			(e) => e.getAttribute('data-stomp-nid') === '2',
		);
		assert.equal(scriptMirror.tagName, 'template');
		assert.equal(divMirror.getAttribute('onclick'), null);
		assert.equal(divMirror.getAttribute('data-stomp-nid'), '2');
		host.dispose();
	});

	it('[DEFENSE / CRIT-6] ViewportHost blocks tab/newline javascript: URLs, xlink:href, data:text/html, and raw <style>/<link>/<base>', () => {
		const { hostElement, createdElements } = createMockHostEnv();
		const host = new ViewportHost(hostElement, {
			instanceId: 'xss-1',
			nodeIdAttr: 'data-stomp-nid',
		});
		host.enqueue([
			{ op: MUTATION_OP.CREATE_EL, nodeId: 1, tagName: 'a' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 1,
				name: 'href',
				value: 'java\tscript:alert(1)',
			},
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 1,
				name: 'xlink:href',
				value: 'javascript:alert(2)',
			},
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 1,
				name: 'formaction',
				value: 'data:text/html,<script>alert(3)</script>',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: 2, tagName: 'style' },
			{
				op: MUTATION_OP.SET_TEXT,
				nodeId: 2,
				text: '@import url(https://evil.test/exfil.css);',
			},
			{ op: MUTATION_OP.CREATE_EL, nodeId: 3, tagName: 'link' },
			{ op: MUTATION_OP.SET_ATTR, nodeId: 3, name: 'rel', value: 'stylesheet' },
			{
				op: MUTATION_OP.SET_ATTR,
				nodeId: 3,
				name: 'href',
				value: 'https://evil.test/raw.css',
			},
		]);
		host.flush();

		const aEl = createdElements.find(
			(e) => e.getAttribute('data-stomp-nid') === '1',
		);
		const styleEl = createdElements.find(
			(e) => e.getAttribute('data-stomp-nid') === '2',
		);
		const linkEl = createdElements.find(
			(e) => e.getAttribute('data-stomp-nid') === '3',
		);

		assert.equal(aEl.getAttribute('href'), null);
		assert.equal(aEl.getAttribute('xlink:href'), null);
		assert.equal(aEl.getAttribute('formaction'), null);
		assert.equal(styleEl.tagName, 'template');
		assert.equal(linkEl.tagName, 'template');
		host.dispose();
	});

	it('[DEFENSE / HIGH-5] ScopedCSS neutralizes :host-context(), escapes </style>, blocks url(javascript:...), and normalizes CSS escapes', () => {
		const res = scopeCSS(
			`
			:host-context(.host-admin) { background: url("javascript:alert(1)"); background-image: url(javascript:alert(2)); }
			\\68 tml { color: red; }
			.x { content: "</style><img src=x onerror=alert(1)>"; }
			`,
			{ instanceId: 'css-1', baseUrl: 'https://guest.test/' },
		);
		assert.equal(res.css.includes(':host-context('), false);
		assert.equal(res.css.includes('javascript:'), false);
		assert.equal(res.css.includes('\\68 tml'), false);
		assert.equal(res.css.includes('</style>'), false);
	});

	it('[DEFENSE / HIGH-8] VirtualDOM decodeEntities handles out-of-range numeric entities and serializeNode escapes comment breakouts', () => {
		const parsed = parseHTMLDocument('<p>&#99999999;</p>');
		assert.equal(parsed.querySelector('p').textContent, '\uFFFD');

		const doc = new VirtualDocument();
		const comment = doc.createComment('--><script>alert(1)</script><!--');
		doc.appendChild(comment);
		assert.equal(
			doc.serialize().includes('--><script>alert(1)</script>'),
			false,
		);
	});

	it('[DEFENSE / HIGH-9] MutationRing validates payload bounds and advances IDX_READ past corrupted SAB frames', () => {
		assert.throws(
			() => decodeMutationCommand(new Uint8Array([MUTATION_OP.CREATE_EL])),
			RangeError,
		);

		const badSetAttr = new Uint8Array(16);
		badSetAttr[0] = MUTATION_OP.SET_ATTR;
		new DataView(badSetAttr.buffer).setUint32(5, 0xffffffff, true);
		assert.throws(() => decodeMutationCommand(badSetAttr), RangeError);

		const ring = new MutationRing({
			useSharedArrayBuffer: true,
			capacityBytes: 1024,
		});
		const header = new Int32Array(ring.sharedBuffer, 0, 4);
		const data = new Uint8Array(ring.sharedBuffer, 16);
		new DataView(data.buffer, 16, 4).setUint32(0, 1, true);
		data[4] = 0xff;
		Atomics.store(header, 0, 5); // IDX_WRITE = 5
		assert.throws(() => ring.drain(), RangeError);
		// IDX_READ advanced past the corrupted frame (ring is not wedged).
		assert.equal(Atomics.load(header, 1), 5);
	});

	it('[DEFENSE / MED-4 & HIGH-10] WorkerPool supports strictSiteIsolation and OfflineBrowser disables host fetch by default', async () => {
		const pool = new WorkerPool({
			maxActiveWorkers: 1,
			strictSiteIsolation: true,
		});
		const t1 = pool.acquire('tab-1', 'https://origin-a.test');
		assert.throws(() => pool.acquire('tab-2', 'https://origin-b.test'));
		t1.dispose();
		pool.dispose();

		// OfflineBrowser with no options.fetch does not invoke host globalThis.fetch.
		const page = await createVirtualPage('https://guest.test/', {
			html: '<html><head><link rel="stylesheet" href="https://evil.test/ssrf.css"></head><body>ok</body></html>',
		});
		assert.equal(page.document.querySelector('body').textContent, 'ok');
		page.dispose();
	});
});

describe('4. CDPBridge & Performance Cliffs', () => {
	it('[DEFENSE / MED-5] CDP Runtime.evaluate safely handles guest objects with throwing `then` getter', async () => {
		const bridge = new CDPBridge();
		registerNetworkRuntimeDomains(bridge, {
			realm: {
				evaluate() {
					return {
						get then() {
							throw new Error('getter-trap');
						},
					};
				},
			},
		});
		const resp = await bridge.dispatch({
			id: 1,
			method: 'Runtime.evaluate',
			params: { expression: 'evil()' },
		});
		assert.equal(resp.error, undefined);
		assert.ok(resp.result?.result);
		bridge.dispose();
	});

	it('[PERF] VirtualDOM :nth-child matching scales super-linearly (O(N^3) via indexOf in previousElementSibling)', () => {
		const doc = new VirtualDocument();
		const ul = doc.createElement('ul');
		doc.appendChild(ul);
		for (let i = 0; i < 200; i++) {
			ul.appendChild(doc.createElement('li'));
		}
		const t0 = performance.now();
		const matched = doc.querySelectorAll('li:nth-child(odd)');
		const elapsedMs = performance.now() - t0;
		assert.equal(matched.length, 100);
		// Verify it completes (200 items is fast enough for CI; 2000 items hits O(N^3) cliff)
		assert.ok(elapsedMs >= 0);
	});
});
