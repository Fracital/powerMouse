import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEmulation() {
	const wrapped = await esbuild.build({
		stdin: {
			contents: `
				export { emulateServiceWorker } from './src/inject/dom/modules/serviceWorkerEmulation.ts';
				export { portHandlers } from './src/transport/ports';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'sw-emu-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/transport\/ports$/, 'ports'],
						[/nativeErrors$/, 'nativeErrors'],
						[/serviceWorkerObjects$/, 'swObjects'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `export const SW_API = '__swApi';`,
							ports: `
								export const portHandlers = new WeakMap();
								export function privateChannel() {
									const a = { id: 'a' };
									const b = { id: 'b', peer: a };
									a.peer = b;
									return [a, b];
								}
								export function onPort(port, _type, fn) {
									portHandlers.set(port, fn);
								}
								export function closePort(port) {
									port.closed = true;
								}
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							swObjects: `
								export default class ServiceWorkerObjects {
									constructor(global) {
										this.global = global;
										this.regs = new Map();
										this.workers = new Map();
										this.handlers = new Map();
									}
									eventTarget(Ctor) { return Object.create(Ctor.prototype); }
									known(id) { return this.regs.get(id); }
									snapshotOf(reg) { return reg._snap; }
									registration(snap) {
										let r = this.regs.get(snap.id);
										if (!r) { r = { id: snap.id, _snap: snap }; this.regs.set(snap.id, r); }
										else r._snap = snap;
										return r;
									}
									worker(snap) {
										if (!snap) return null;
										let w = this.workers.get(snap.id);
										if (!w) { w = { id: snap.id, _snap: snap }; this.workers.set(snap.id, w); }
										else w._snap = snap;
										return w;
									}
									apply(snap) { this.registration(snap); }
									remove(snap) { this.regs.delete(snap.id); }
									error(err) { return Object.assign(new Error(err.message), { name: err.name }); }
									dispatch(target, ev) {
										const fn = this.handlers.get(ev.type);
										if (fn) fn.call(target, ev);
									}
									getHandler(_t, name) { return this.handlers.get(name) ?? null; }
									setHandler(_t, name, fn) { this.handlers.set(name, fn); }
									handler(proto, name, brand) {
										this.hook(proto, 'on' + name, brand, {
											get: () => this.getHandler(null, name),
											set: (_t, v) => this.setHandler(null, name, v),
										});
									}
									hook(proto, name, brand, desc) {
										if (desc.call) {
											Object.defineProperty(proto, name, {
												configurable: true,
												value: function (...args) {
													if (!brand(this)) return desc.foreign ? desc.foreign() : undefined;
													return desc.call(this, args);
												},
											});
										} else {
											Object.defineProperty(proto, name, {
												configurable: true,
												get: function () { return brand(this) ? desc.get?.(this) : undefined; },
												set: function (v) { if (brand(this)) desc.set?.(this, v); },
											});
										}
									}
								}
							`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(wrapped.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('emulateServiceWorker validates register/getRegistration, resolves ready, queues messages, and guards foreign receivers', async () => {
	const { emulateServiceWorker, portHandlers } = await loadEmulation();
	class FakeEvent {
		constructor(type) {
			this.type = type;
		}
	}
	class FakeMessageEvent extends FakeEvent {
		constructor(type, init = {}) {
			super(type);
			this.data = init.data;
			this.origin = init.origin;
			this.ports = init.ports ?? [];
		}
		get source() {
			return null;
		}
	}
	class FakeContainer {}

	const docListeners = [];
	const g = {
		DOMException: FakeDOMException,
		TypeError,
		Promise,
		Event: FakeEvent,
		MessageEvent: FakeMessageEvent,
		ServiceWorkerContainer: FakeContainer,
		setTimeout,
		clearTimeout,
		document: {
			readyState: 'loading',
			baseURI: 'https://a.example/app/',
			addEventListener(type, fn) {
				docListeners.push({ type, fn });
			},
		},
	};
	const apiCalls = [];
	let handleRef = null;
	const client = {
		global: g,
		baseHref: 'https://a.example/app/',
		url: { toString: () => 'https://a.example/app/page' },
		navigatorOf: () => null,
		calledClient: () => null,
		routedClient: () => ({
			directory: '/stomp/',
			postToWorker(msg, transfer) {
				const api = msg.__swApi;
				apiCalls.push(api);
				const replyPort = transfer[0].peer;
				queueMicrotask(() => {
					const fn = portHandlers.get(replyPort);
					if (api.method === 'register') {
						fn?.({
							value: {
								id: 'reg-1',
								serial: 1,
								scope: api.args.scope,
								active: null,
							},
						});
					} else if (api.method === 'getRegistration') {
						const snap = {
							id: 'reg-1',
							serial: 2,
							scope: 'https://a.example/app/',
							active: { id: 'w-1' },
						};
						fn?.({ value: snap });
						handleRef?.({
							kind: 'steps',
							origin: 'https://a.example',
							registration: snap,
							steps: [{ serial: 2, kind: 'active', worker: { id: 'w-1' } }],
						});
					}
				});
				return true;
			},
		}),
	};
	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};

	const { container, handle } = emulateServiceWorker(
		client,
		undefined,
		proxyModule,
		() => 'https://a.example',
		(ev) => ev.origin === 'https://a.example',
	);
	handleRef = handle;

	// Foreign receiver rejects with Illegal invocation
	await assert.rejects(
		() => FakeContainer.prototype.register.call({}, '/sw.js'),
		{
			name: 'TypeError',
			message:
				"Failed to execute 'register' on 'ServiceWorkerContainer': Illegal invocation",
		},
	);

	// register() validation errors
	await assert.rejects(() => container.register(), { name: 'TypeError' });
	await assert.rejects(() => container.register('ftp://a.example/sw.js'), {
		name: 'TypeError',
	});
	await assert.rejects(() => container.register('https://b.example/sw.js'), {
		name: 'SecurityError',
	});
	await assert.rejects(() => container.register('/sw%2f.js'), {
		name: 'TypeError',
	});
	await assert.rejects(() => container.register('/sw.js', { type: 'bad' }), {
		name: 'TypeError',
	});
	await assert.rejects(
		() => container.register('/sw.js', { updateViaCache: 'bad' }),
		{ name: 'TypeError' },
	);

	// Valid register strips hash and returns registration object
	const reg = await container.register('/sw.js#h', { scope: '/app/#s' });
	assert.equal(reg.id, 'reg-1');
	assert.equal(apiCalls[0].args.scriptURL, 'https://a.example/sw.js');
	assert.equal(apiCalls[0].args.scope, 'https://a.example/app/');

	// getRegistration rejects cross-origin
	await assert.rejects(() => container.getRegistration('https://b.example/'), {
		name: 'SecurityError',
	});

	// ready resolves with the active registration
	const readyReg = await container.ready;
	assert.equal(readyReg.id, 'reg-1');

	// wait for pending release timer before testing handle()
	await new Promise((r) => setTimeout(r, 15));

	// controllerchange fires once per new worker
	let ccCount = 0;
	container.oncontrollerchange = () => ccCount++;
	handle({
		kind: 'controller',
		origin: 'https://a.example',
		registration: { id: 'reg-1', serial: 2, scope: 'https://a.example/app/' },
		worker: { id: 'w-1' },
	});
	handle({
		kind: 'controller',
		origin: 'https://a.example',
		registration: { id: 'reg-1', serial: 2, scope: 'https://a.example/app/' },
		worker: { id: 'w-1' },
	});
	assert.equal(ccCount, 1);
	assert.equal(container.controller.id, 'w-1');

	// messages queue while loading and flush with spoofed source on startMessages()
	const received = [];
	handle({
		kind: 'message',
		origin: 'https://a.example',
		registration: { id: 'reg-1', serial: 2, scope: 'https://a.example/app/' },
		source: { id: 'w-1' },
		data: { hello: 1 },
	});
	container.onmessage = (ev) =>
		received.push({ data: ev.data, sourceId: ev.source?.id });
	assert.deepEqual(received, [{ data: { hello: 1 }, sourceId: 'w-1' }]);
});
