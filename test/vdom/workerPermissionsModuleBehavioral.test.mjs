import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadWorkerPermissionsModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-worker-perms-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		const errorsStub = join(dir, 'errors.mjs');
		const routeStub = join(dir, 'routeURL.mjs');
		const gatesStub = join(dir, 'permissionGates.mjs');
		const devicesStub = join(dir, 'deviceGrants.mjs');
		const collectionsStub = join(dir, 'ownCollections.mjs');

		writeFileSync(proxyStub, `export default class ProxyModule {}\n`);
		writeFileSync(
			errorsStub,
			`export function withStack(err) { return err; }\n`,
		);
		writeFileSync(
			routeStub,
			`export function routeBinary(url) { return 'binary:' + url.url.href; }\n`,
		);
		writeFileSync(
			gatesStub,
			`
export function notificationParts(ctx, Target) {
	globalThis.__notifCalls = (globalThis.__notifCalls || 0) + 1;
	globalThis.__notifCtx = ctx;
	return function (target, args, newTarget) {
		return { title: args[0], routed: ctx.route('https://app.example/icon.png'), newTarget: !!newTarget };
	};
}
`,
		);
		writeFileSync(
			devicesStub,
			`
export function hookDevices(ctx, kind, object) {
	globalThis.__deviceHooks.push({ kind, object, ctx });
}
`,
		);
		writeFileSync(collectionsStub, `export const OwnWeakMap = WeakMap;\n`);

		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { default as WorkerPermissionsModule } from ${JSON.stringify(join(rootDir, 'src/inject/worker/modules/Permissions.ts'))};
export { default as StompURL } from ${JSON.stringify(join(rootDir, 'src/StompURL.ts'))};
export { PERMISSION_ROUTE } from ${JSON.stringify(join(rootDir, 'src/transport/messages.ts'))};
`,
		);

		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
						build.onResolve({ filter: /nativeErrors$/ }, () => ({
							path: errorsStub,
						}));
						build.onResolve({ filter: /\.\.\/\.\.\/\.\.\/routeURL$/ }, () => ({
							path: routeStub,
						}));
						build.onResolve({ filter: /permissionGates$/ }, () => ({
							path: gatesStub,
						}));
						build.onResolve({ filter: /deviceGrants$/ }, () => ({
							path: devicesStub,
						}));
						build.onResolve({ filter: /ownCollections$/ }, () => ({
							path: collectionsStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeHarness(
	StompURL,
	{
		url = 'https://app.example/worker.js',
		partition = '',
		states = {},
		usbObj = { name: 'usb' },
		hidObj = null,
		serialObj = { name: 'serial' },
	} = {},
) {
	const fetched = [];
	const listeners = new Map();
	const proxyModule = {
		wrapFunction(target, wrapper, construct) {
			const wrapped = construct
				? function (...args) {
						return wrapper(target, this, args, new.target);
					}
				: function (...args) {
						return wrapper(target, this, args);
					};
			Object.setPrototypeOf(wrapped, target);
			return wrapped;
		},
	};

	class PermissionStatus {
		#nativeState;
		constructor(state) {
			this.#nativeState = state;
		}
		get state() {
			return this.#nativeState;
		}
	}

	class Permissions {
		async query() {
			return new PermissionStatus('prompt');
		}
	}

	class EventTarget {
		addEventListener(type, listener) {
			listeners.set(type, listener);
		}
	}

	class Event {
		stopImmediatePropagation() {
			this.stopped = true;
		}
	}

	class Notification {
		static get permission() {
			return 'default';
		}
	}

	class WorkerNavigator {
		get usb() {
			return usbObj;
		}
		get hid() {
			return hidObj;
		}
		get serial() {
			return serialObj;
		}
	}

	const global = {
		DOMException,
		location: new URL('https://proxy.example/stomp/worker.js'),
		Permissions,
		PermissionStatus,
		EventTarget,
		Event,
		Notification,
		WorkerNavigator,
	};

	const codec = {
		encode: (s) => s,
		decode: (s) => s,
		encodeStable: (s) => s,
	};

	const client = {
		global,
		url: new StompURL(url, codec, '/stomp/'),
		baseHref: url,
		directory: '/stomp/',
		partition,
		originOf: (loc) => loc.origin,
		getModule: () => proxyModule,
		async nativeFetch(reqUrl, init) {
			fetched.push({ reqUrl, body: JSON.parse(init.body) });
			return {
				ok: true,
				async json() {
					return { states };
				},
			};
		},
	};

	return { client, global, fetched, listeners };
}

test('WorkerPermissionsModule queries partitioned site, overrides simulated permissions, and stops native change events', async () => {
	globalThis.__deviceHooks = [];
	globalThis.__notifCalls = 0;
	const { WorkerPermissionsModule, StompURL, PERMISSION_ROUTE } =
		await loadWorkerPermissionsModule();
	const { client, global, fetched, listeners } = makeHarness(StompURL, {
		partition: '^https://top.example',
		states: {
			notifications: 'granted',
			geolocation: 'denied',
		},
	});

	new WorkerPermissionsModule(client).apply();

	const permissions = new global.Permissions();
	const pushStatus = await permissions.query({ name: 'push' });
	const geoStatus = await permissions.query({ name: 'geolocation' });
	const otherStatus = await permissions.query({ name: 'accelerometer' });

	assert.equal(fetched.length, 1);
	assert.equal(
		fetched[0].reqUrl,
		`https://proxy.example/stomp/${PERMISSION_ROUTE}`,
	);
	assert.deepEqual(fetched[0].body, {
		op: 'states',
		site: 'https://top.example',
	});

	assert.equal(pushStatus.state, 'granted');
	assert.equal(geoStatus.state, 'denied');
	assert.equal(otherStatus.state, 'prompt');

	const ev = new global.Event();
	listeners.get('change')(ev);
	assert.equal(ev.stopped, true);
	assert.equal(global.Notification.permission, 'granted');
});

test('WorkerPermissionsModule falls back to denied Notification.permission and origin site', async () => {
	globalThis.__deviceHooks = [];
	globalThis.__notifCalls = 0;
	const { WorkerPermissionsModule, StompURL } =
		await loadWorkerPermissionsModule();
	const { client, global, fetched } = makeHarness(StompURL, {
		partition: '',
		states: { notifications: 'prompt' },
	});

	new WorkerPermissionsModule(client).apply();
	await new global.Permissions().query({ name: 'notifications' });

	assert.equal(fetched[0].body.site, 'https://app.example');
	assert.equal(global.Notification.permission, 'denied');

	const n1 = new global.Notification('hi');
	const n2 = new global.Notification('again');
	assert.equal(globalThis.__notifCalls, 1);
	assert.equal(n1.title, 'hi');
	assert.equal(n1.routed, 'binary:https://app.example/icon.png');
	assert.equal(n1.newTarget, true);
	assert.equal(n2.title, 'again');
});

test('WorkerPermissionsModule lazily hooks usb/serial once and skips null hid', async () => {
	globalThis.__deviceHooks = [];
	globalThis.__notifCalls = 0;
	const { WorkerPermissionsModule, StompURL } =
		await loadWorkerPermissionsModule();
	const { client, global } = makeHarness(StompURL, {
		usbObj: { kind: 'usb' },
		hidObj: null,
		serialObj: { kind: 'serial' },
	});

	new WorkerPermissionsModule(client).apply();
	const nav = new global.WorkerNavigator();
	assert.equal(globalThis.__deviceHooks.length, 0);

	assert.deepEqual(nav.usb, { kind: 'usb' });
	assert.deepEqual(nav.usb, { kind: 'usb' });
	assert.equal(nav.hid, null);
	assert.deepEqual(nav.serial, { kind: 'serial' });

	assert.deepEqual(
		globalThis.__deviceHooks.map((h) => h.kind),
		['usb', 'serial'],
	);
});
