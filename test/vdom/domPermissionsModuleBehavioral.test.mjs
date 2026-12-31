import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPermissionsWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as PermissionsModule, isObject } from './src/inject/dom/modules/Permissions.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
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
				name: 'permissions-stubs',
				setup(build) {
					const stubs = [
						[/profile$/, 'profile'],
						[/routeURL$/, 'routeURL'],
						[/StompURL$/, 'StompURL'],
						[/transport\/messages$/, 'messages'],
						[/transport\/ports$/, 'ports'],
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/lazyInterface$/, 'lazyInterface'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							profile: `export function nativeStoreKey(k) { return k; }`,
							routeURL: `export function routeBinary(u) { return 'bin:' + u; }`,
							StompURL: `export default class StompURL { constructor(u) { this.u = u; } toString() { return String(this.u); } }`,
							messages: `export const PERMISSION = 'permission';`,
							ports: `
								export const portHandlers = new WeakMap();
								export function privateChannel() {
									const a = { id: 'a' };
									const b = { id: 'b', peer: a };
									a.peer = b;
									return [a, b];
								}
								export function onPort(port, _type, fn) { portHandlers.set(port, fn); }
								export function closePort(port) { port.closed = true; }
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyMap extends Map {}
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
							lazyInterface: `export function lazyInterface() { return () => {}; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('PermissionsModule enforces site states, storage-access, policy denials, Notification.permission, and devicesRefused fallback', async () => {
	const { PermissionsModule, isObject, setDeferredImpl, portHandlers } =
		await loadPermissionsWithHooks();

	assert.equal(isObject(null), false);
	assert.equal(isObject('x'), false);
	assert.equal(isObject({}), true);
	assert.equal(
		isObject(() => {}),
		true,
	);

	const lsMap = new Map();
	class FakeStorage {
		getItem(k) {
			return lsMap.get(k) ?? null;
		}
		setItem(k, v) {
			lsMap.set(k, String(v));
		}
	}
	class FakeEvent {
		stopImmediatePropagation() {}
	}
	class FakeEventTarget {
		addEventListener() {}
		dispatchEvent() {
			return true;
		}
	}
	class FakePermissionStatus extends FakeEventTarget {
		constructor(state = 'prompt') {
			super();
			this._state = state;
		}
		get state() {
			return this._state;
		}
	}
	class FakePermissions {
		async query() {
			return new FakePermissionStatus('prompt');
		}
	}
	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'featurePolicy', {
		configurable: true,
		get: () => ({
			features: () => ['geolocation', 'camera', 'speaker-selection'],
			allowsFeature: (f) => f !== 'camera',
		}),
	});
	class FakeNavigator {}
	const nav = new FakeNavigator();
	nav.permissions = new FakePermissions();
	class FakeMediaDevices {
		async enumerateDevices() {
			return [{ kind: 'audioinput' }];
		}
		async getUserMedia() {
			return 'stream';
		}
	}
	class FakeMediaDeviceInfo {
		get deviceId() {
			return 'real-dev-id';
		}
		get groupId() {
			return 'real-grp-id';
		}
		get label() {
			return 'Mic';
		}
		get kind() {
			return 'audioinput';
		}
		toJSON() {
			return {};
		}
	}
	class FakeHTMLMediaElement {
		get sinkId() {
			return 'real-sink';
		}
		async setSinkId() {}
	}
	class FakeNotification {}
	Object.defineProperty(FakeNotification, 'permission', {
		configurable: true,
		get: () => 'default',
	});
	FakeNotification.requestPermission = async () => 'granted';
	class FakeGeolocation {
		getCurrentPosition() {}
		watchPosition() {
			return 99;
		}
		clearWatch(id) {
			this._cleared = id;
		}
	}
	class FakeGeoError {}
	const geo = new FakeGeolocation();

	const g = {
		Array,
		Promise,
		DOMException: FakeDOMException,
		Event: FakeEvent,
		EventTarget: FakeEventTarget,
		Storage: FakeStorage,
		Document: FakeDocument,
		document: new FakeDocument(),
		Navigator: FakeNavigator,
		navigator: nav,
		Permissions: FakePermissions,
		PermissionStatus: FakePermissionStatus,
		MediaDevices: FakeMediaDevices,
		MediaDeviceInfo: FakeMediaDeviceInfo,
		HTMLMediaElement: FakeHTMLMediaElement,
		Notification: FakeNotification,
		Geolocation: FakeGeolocation,
		GeolocationPositionError: FakeGeoError,
		OverconstrainedError: class OverconstrainedError extends Error {},
	};
	Object.defineProperty(g, 'localStorage', {
		configurable: true,
		get: () => new FakeStorage(),
	});
	Object.defineProperty(FakeNavigator.prototype, 'mediaDevices', {
		configurable: true,
		get: () => new FakeMediaDevices(),
	});

	setDeferredImpl((name) => {
		if (name === 'installDeviceIds') {
			throw new Error('deviceIds part missing');
		}
		if (name === 'positionCall') {
			return () => () => {};
		}
		if (name === 'notificationCall') {
			return () => () => Promise.resolve('granted');
		}
		throw new Error('unexpected deferred: ' + name);
	});

	const client = {
		global: g,
		nested: false,
		topOrigin: 'https://a.example',
		profile: '',
		directory: '/stomp/',
		baseHref: 'https://a.example/page',
		url: { url: new URL('https://a.example/page') },
		routedClient: () => ({
			directory: '/stomp/',
			postToWorker(msg, transfer) {
				if (msg.permission?.op === 'states') {
					const replyPort = transfer[0].peer;
					queueMicrotask(() => {
						portHandlers.get(replyPort)?.({
							states: { geolocation: 'granted', notifications: 'prompt' },
							features: { geolocation: true, camera: true },
						});
					});
					return true;
				}
				return false;
			},
		}),
		calledClient: () => null,
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	const mod = new PermissionsModule(client);
	mod.apply();

	// Simulated permission returns worker state; camera denied by browser policy; top-level storage-access granted
	assert.equal(
		(await nav.permissions.query({ name: 'geolocation' })).state,
		'granted',
	);
	assert.equal(
		(await nav.permissions.query({ name: 'camera' })).state,
		'denied',
	);
	assert.equal(
		(await nav.permissions.query({ name: 'storage-access' })).state,
		'granted',
	);
	assert.equal(await mod.documentPolicy('geolocation'), true);

	// Notification.permission reflects prompt -> default and requestPermission delegates
	assert.equal(FakeNotification.permission, 'default');
	assert.equal(await FakeNotification.requestPermission(), 'granted');

	// devicesRefused fallback: enumerateDevices rejects, deviceId throws, non-literal sinkId is masked
	await assert.rejects(() => new FakeMediaDevices().enumerateDevices(), {
		message: 'deviceIds part missing',
	});
	assert.throws(() => new FakeMediaDeviceInfo().deviceId, {
		message: 'deviceIds part missing',
	});
	assert.equal(new FakeHTMLMediaElement().sinkId, '');

	// watchPosition hands out an immediate id and clearWatch clears pending id with -1
	const watchId = geo.watchPosition(() => {});
	assert.equal(watchId, 1);
	geo.clearWatch(watchId);
	assert.equal(geo._cleared, -1);
});
