import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadInstallDeviceIds() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { installDeviceIds } from './src/inject/dom/deviceIds.ts';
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
				name: 'device-ids-stubs',
				setup(build) {
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'deferred',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'Proxy') {
							return {
								loader: 'js',
								contents: `export default class ProxyModule {}`,
							};
						}
						if (args.path === 'ownCollections') {
							return {
								loader: 'js',
								contents: `
									export class LazyMap extends Map {}
									export class LazyWeakMap extends WeakMap {}
									export class LazyWeakSet extends WeakSet {}
								`,
							};
						}
						if (args.path === 'deferred') {
							return {
								loader: 'js',
								contents: `
									export function deferred() {
										return (ctx) => ({
											shownIn: (v) => ({ wrapped: v }),
											names: () => true,
											track: (c) => c,
											toReal: (key, val) => ctx.realOf[key].get(val) ?? val,
											sink: async (isCtx, native, that, args) => native.apply(that, args),
											over: (obj, patch) => ({ ...obj, ...patch }),
											elsewhere: () => (c) => c,
											incoming: async (v) => v,
										});
									}
								`,
							};
						}
						return { loader: 'js', contents: '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.installDeviceIds;
}

class FakeEvent {
	constructor(type) {
		this.type = type;
		this.stopped = false;
	}
	stopImmediatePropagation() {
		this.stopped = true;
	}
}

class FakeEventTarget {
	constructor() {
		this._listeners = new Map();
	}
	addEventListener(type, fn) {
		let list = this._listeners.get(type);
		if (!list) this._listeners.set(type, (list = []));
		list.push(fn);
	}
	dispatchEvent(event) {
		for (const fn of this._listeners.get(event.type) ?? []) {
			fn(event);
			if (event.stopped) break;
		}
		return true;
	}
}

class FakeMediaDeviceInfo {
	constructor(kind, deviceId, groupId, label) {
		this._kind = kind;
		this._deviceId = deviceId;
		this._groupId = groupId;
		this._label = label;
	}
	get kind() {
		return this._kind;
	}
	get deviceId() {
		return this._deviceId;
	}
	get groupId() {
		return this._groupId;
	}
	get label() {
		return this._label;
	}
	toJSON() {
		return {
			kind: this._kind,
			deviceId: this._deviceId,
			groupId: this._groupId,
			label: this._label,
		};
	}
}

class FakeInputDeviceInfo extends FakeMediaDeviceInfo {
	getCapabilities() {
		return {
			deviceId: this._deviceId,
			groupId: this._groupId,
			sampleRate: { min: 48000, max: 48000 },
		};
	}
}

function makeFakeGlobal(devicesRef) {
	class FakeMediaDevices extends FakeEventTarget {
		async enumerateDevices() {
			return devicesRef.list;
		}
	}
	const mediaDevices = new FakeMediaDevices();
	class FakeNavigator {
		get mediaDevices() {
			return mediaDevices;
		}
	}
	class FakeHTMLMediaElement {
		constructor(sinkId = '') {
			this._sinkId = sinkId;
		}
		get sinkId() {
			return this._sinkId;
		}
		async setSinkId(id) {
			this._sinkId = id;
		}
	}
	class FakeAudioContext {
		constructor(options = {}) {
			this.options = options;
			this._sinkId = options.sinkId ?? '';
		}
		get sinkId() {
			return this._sinkId;
		}
		async setSinkId(id) {
			this._sinkId = id;
		}
	}
	const global = {
		Array,
		Promise,
		Uint8Array,
		TextEncoder,
		crypto: webcrypto,
		Event: FakeEvent,
		EventTarget: FakeEventTarget,
		MediaDevices: FakeMediaDevices,
		MediaDeviceInfo: FakeMediaDeviceInfo,
		InputDeviceInfo: FakeInputDeviceInfo,
		Navigator: FakeNavigator,
		navigator: new FakeNavigator(),
		HTMLMediaElement: FakeHTMLMediaElement,
		AudioContext: FakeAudioContext,
		webkitAudioContext: FakeAudioContext,
	};
	return { global, mediaDevices };
}

function makeClient(global) {
	const proxyModule = {
		wrapFunction(native, wrap, isCtor) {
			if (isCtor) {
				return new Proxy(native, {
					apply: (t, that, args) => wrap(t, that, args, undefined),
					construct: (t, args, newTarget) =>
						wrap(t, undefined, args, newTarget),
				});
			}
			return function (...args) {
				return wrap(native, this, args);
			};
		},
	};
	return {
		global,
		getModule: () => proxyModule,
	};
}

test('installDeviceIds: returns safe fallback when browser APIs are missing', async () => {
	const installDeviceIds = await loadInstallDeviceIds();
	const client = makeClient({ MediaDevices: undefined });
	const res = installDeviceIds(
		client,
		async () => 'salt',
		async () => {},
		() => true,
		() => true,
		false,
	);
	assert.equal(res.mediaOf, undefined);
	assert.equal(await res.deviceIds.incoming('x'), 'x');
	assert.equal(res.deviceIds.elsewhere(false)('c'), 'c');
});

test('installDeviceIds: hashes ids, collapses denied kinds, redacts capabilities, and hides unknown hex sinkIds', async () => {
	const installDeviceIds = await loadInstallDeviceIds();
	const realMicId = 'a'.repeat(64);
	const realCam1 = 'b'.repeat(64);
	const realCam2 = 'c'.repeat(64);
	const realGroup = 'd'.repeat(64);
	const devicesRef = {
		list: [
			new FakeInputDeviceInfo(
				'audioinput',
				realMicId,
				realGroup,
				'Built-in Mic',
			),
			new FakeInputDeviceInfo('audioinput', 'default', realGroup, 'Default'),
			new FakeInputDeviceInfo('videoinput', realCam1, realGroup, 'Cam 1'),
			new FakeInputDeviceInfo('videoinput', realCam2, realGroup, 'Cam 2'),
		],
	};
	const { global, mediaDevices } = makeFakeGlobal(devicesRef);
	const perms = { microphone: true, camera: false };
	const client = makeClient(global);

	const { mediaOf } = installDeviceIds(
		client,
		async () => 'origin-salt-1',
		async () => {},
		(name) => perms[name],
		() => false,
		false,
	);
	assert.equal(typeof mediaOf, 'function');

	const list = await mediaDevices.enumerateDevices();
	// Both mics are shown, two denied cameras collapse to one nameless entry
	assert.equal(list.length, 3);
	const mic = list[0];
	const def = list[1];
	const cam = list[2];

	assert.match(mic.deviceId, /^[0-9a-f]{64}$/);
	assert.notEqual(mic.deviceId, realMicId);
	assert.match(mic.groupId, /^[0-9a-f]{64}$/);
	assert.notEqual(mic.groupId, realGroup);
	assert.equal(mic.label, 'Built-in Mic');
	assert.equal(mic.toJSON().deviceId, mic.deviceId);
	assert.equal(mic.getCapabilities().deviceId, mic.deviceId);

	// Literal 'default' stays unchanged
	assert.equal(def.deviceId, 'default');

	// Denied camera is nameless with empty capabilities
	assert.equal(cam.deviceId, '');
	assert.equal(cam.groupId, '');
	assert.equal(cam.label, '');
	assert.deepEqual(cam.getCapabilities(), {});

	// Unknown 64-hex sinkId is blanked; known real id maps to shown id
	const knownMedia = new global.HTMLMediaElement(realMicId);
	const unknownMedia = new global.HTMLMediaElement('f'.repeat(64));
	assert.equal(knownMedia.sinkId, mic.deviceId);
	assert.equal(unknownMedia.sinkId, '');

	// AudioContext constructor maps shown sinkId back to real id
	const ctx = new global.AudioContext({ sinkId: mic.deviceId });
	assert.equal(ctx.options.sinkId, realMicId);
	assert.equal(ctx.sinkId, mic.deviceId);
});

test('installDeviceIds: devicechange watcher filters events when site lacks full permission', async () => {
	const installDeviceIds = await loadInstallDeviceIds();
	const devicesRef = {
		list: [
			new FakeMediaDeviceInfo('audioinput', '1'.repeat(64), 'g1', 'Mic 1'),
		],
	};
	const { global } = makeFakeGlobal(devicesRef);
	const client = makeClient(global);

	installDeviceIds(
		client,
		async () => 'salt-2',
		async () => {},
		(name) => name === 'microphone',
		() => false,
		true,
	);

	// Accessing navigator.mediaDevices installs the watcher once
	const media = global.navigator.mediaDevices;
	const seen = [];
	media.addEventListener('devicechange', (e) => seen.push(e));

	// Same device list -> original event stopped, no synthetic event emitted
	const ev1 = new FakeEvent('devicechange');
	media.dispatchEvent(ev1);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(ev1.stopped, true);
	assert.equal(seen.length, 0);

	// Changed device list -> original event stopped, synthetic event emitted
	devicesRef.list = [
		new FakeMediaDeviceInfo('audioinput', '2'.repeat(64), 'g2', 'Mic 2'),
	];
	const ev2 = new FakeEvent('devicechange');
	media.dispatchEvent(ev2);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(ev2.stopped, true);
	assert.equal(seen.length, 1);
});
