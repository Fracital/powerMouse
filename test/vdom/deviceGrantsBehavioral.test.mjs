import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeNativeToString(nativeMap) {
	return function () {
		if (nativeMap.has(this)) {
			return `function ${nativeMap.get(this)}() { [native code] }`;
		}
		return Function.prototype.toString.call(this);
	};
}

function makeWrap() {
	return (fn, wrapper) => {
		return function (...args) {
			return wrapper(fn, this, args);
		};
	};
}

function makeError(message, name) {
	const err = new Error(message);
	err.name = name;
	return err;
}

test('hookDevices filters USB devices, handles grant/forget, and blocks ungranted events', async () => {
	const mod = await bundleAndImport('src/inject/deviceGrants.ts');
	const natives = new Map();

	const usbFields = [
		'vendorId',
		'productId',
		'serialNumber',
		'manufacturerName',
		'productName',
		'deviceClass',
		'deviceSubclass',
		'deviceProtocol',
		'deviceVersionMajor',
		'deviceVersionMinor',
		'deviceVersionSubminor',
	];

	class FakeEvent {}
	FakeEvent.prototype.stopImmediatePropagation = function () {
		this._stopped = true;
	};
	Object.defineProperty(FakeEvent.prototype, 'target', {
		configurable: true,
		get() {
			return this._target;
		},
	});

	const listeners = new Map();
	class FakeEventTarget {}
	FakeEventTarget.prototype.addEventListener = function (type, cb, capture) {
		listeners.set(type, { cb, capture });
	};

	class USBDevice {
		constructor(fields) {
			Object.assign(this, fields);
			this.closed = false;
			this.nativeForgotten = false;
		}
		async close() {
			this.closed = true;
		}
		async forget() {
			this.nativeForgotten = true;
		}
	}
	for (const field of usbFields) {
		const backing = `_${field}`;
		const getter = function () {
			return this[backing];
		};
		natives.set(getter, `get ${field}`);
		Object.defineProperty(USBDevice.prototype, field, {
			configurable: true,
			get: getter,
		});
	}

	const devA = new USBDevice({
		_vendorId: 1,
		_productId: 2,
		_serialNumber: 'AAA',
		_manufacturerName: 'M',
		_productName: 'PA',
		_deviceClass: 0,
		_deviceSubclass: 0,
		_deviceProtocol: 0,
		_deviceVersionMajor: 1,
		_deviceVersionMinor: 0,
		_deviceVersionSubminor: 0,
	});
	const devB = new USBDevice({
		_vendorId: 3,
		_productId: 4,
		_serialNumber: 'BBB',
		_manufacturerName: 'M',
		_productName: 'PB',
		_deviceClass: 0,
		_deviceSubclass: 0,
		_deviceProtocol: 0,
		_deviceVersionMajor: 1,
		_deviceVersionMinor: 0,
		_deviceVersionSubminor: 0,
	});
	const keyA = '1|2|AAA|M|PA|0|0|0|1|0|0|';

	class USB {
		async getDevices() {
			return [devA, devB];
		}
		async requestDevice() {
			return devB;
		}
	}

	class USBConnectionEvent {}
	const evDevGetter = function () {
		return this._device;
	};
	natives.set(evDevGetter, 'get device');
	Object.defineProperty(USBConnectionEvent.prototype, 'device', {
		configurable: true,
		get: evDevGetter,
	});

	const usb = new USB();
	const ops = [];
	const grants = [{ key: keyA, services: [] }];
	let forgetElsewhere = true;

	mod.hookDevices(
		{
			global: {
				USB,
				USBDevice,
				USBConnectionEvent,
				Event: FakeEvent,
				EventTarget: FakeEventTarget,
			},
			wrap: makeWrap(),
			ask: async (op) => {
				ops.push(op);
				if (op.op === 'devices') return [...grants];
				if (op.op === 'grant') {
					grants.push({ key: op.key, services: op.services });
					return true;
				}
				if (op.op === 'forget') {
					const idx = grants.findIndex((g) => g.key === op.key);
					if (idx !== -1) grants.splice(idx, 1);
					return forgetElsewhere;
				}
				return null;
			},
			nativeToString: makeNativeToString(natives),
			salt: async () => null,
			error: makeError,
		},
		'usb',
		usb,
	);

	// Only granted device A is listed.
	assert.deepEqual(await usb.getDevices(), [devA]);

	// connect event: ungranted devB is stopped, granted devA passes.
	const connect = listeners.get('connect');
	assert.equal(connect.capture, true);
	const evB = Object.assign(new FakeEvent(), { _device: devB });
	connect.cb(evB);
	assert.equal(evB._stopped, true);
	const evA = Object.assign(new FakeEvent(), { _device: devA });
	connect.cb(evA);
	assert.equal(evA._stopped, undefined);

	// requestDevice grants devB.
	assert.equal(await usb.requestDevice({}), devB);
	assert.deepEqual(await usb.getDevices(), [devA, devB]);

	// forget when another site holds devA skips native forget and closes device.
	await devA.forget();
	assert.equal(devA.nativeForgotten, false);
	assert.equal(devA.closed, true);

	// forget when no other site holds devB calls native forget.
	forgetElsewhere = false;
	await devB.forget();
	assert.equal(devB.nativeForgotten, true);
});

test('hookDevices hashes Bluetooth ids by salt and enforces granted services', async () => {
	const mod = await bundleAndImport('src/inject/deviceGrants.ts');
	const natives = new Map();

	class BluetoothDevice {
		constructor(id) {
			this._id = id;
			this.gatt = {
				disconnected: false,
				disconnect() {
					this.disconnected = true;
				},
			};
		}
	}
	const idGetter = function () {
		return this._id;
	};
	natives.set(idGetter, 'get id');
	Object.defineProperty(BluetoothDevice.prototype, 'id', {
		configurable: true,
		get: idGetter,
	});

	class BluetoothRemoteGATTService {
		constructor(uuid) {
			this._uuid = uuid;
		}
	}
	const uuidGetter = function () {
		return this._uuid;
	};
	natives.set(uuidGetter, 'get uuid');
	Object.defineProperty(BluetoothRemoteGATTService.prototype, 'uuid', {
		configurable: true,
		get: uuidGetter,
	});

	class BluetoothRemoteGATTServer {
		constructor(device) {
			this._device = device;
		}
		async getPrimaryService(u) {
			return new BluetoothRemoteGATTService(u);
		}
		async getPrimaryServices() {
			return [
				new BluetoothRemoteGATTService('svc-allowed'),
				new BluetoothRemoteGATTService('svc-secret'),
			];
		}
	}
	const serverDevGetter = function () {
		return this._device;
	};
	natives.set(serverDevGetter, 'get device');
	Object.defineProperty(BluetoothRemoteGATTServer.prototype, 'device', {
		configurable: true,
		get: serverDevGetter,
	});

	const btDev = new BluetoothDevice('raw-hw-id');
	class Bluetooth {
		async getDevices() {
			return [btDev];
		}
		async requestDevice() {
			return btDev;
		}
	}
	const bt = new Bluetooth();
	const grants = [{ key: 'raw-hw-id|', services: ['svc-allowed'] }];

	mod.hookDevices(
		{
			global: {
				Bluetooth,
				BluetoothDevice,
				BluetoothRemoteGATTServer,
				BluetoothRemoteGATTService,
				BluetoothUUID: { getService: (name) => String(name) },
			},
			wrap: makeWrap(),
			ask: async (op) => {
				if (op.op === 'devices') return grants;
				return null;
			},
			nativeToString: makeNativeToString(natives),
			salt: async () => 'origin-salt-1',
			error: makeError,
		},
		'bluetooth',
		bt,
	);

	const listed = await bt.getDevices();
	assert.equal(listed.length, 1);
	assert.equal(btDev.id.length, 24);
	assert.notEqual(btDev.id, 'raw-hw-id');

	const server = new BluetoothRemoteGATTServer(btDev);
	await assert.rejects(
		() => server.getPrimaryService('svc-secret'),
		(err) => err.name === 'SecurityError',
	);
	const allowed = await server.getPrimaryService('svc-allowed');
	assert.equal(allowed.uuid, 'svc-allowed');

	const all = await server.getPrimaryServices();
	assert.deepEqual(
		all.map((s) => s.uuid),
		['svc-allowed'],
	);
});

test('hookDevices refuses devices when getters are not native', async () => {
	const mod = await bundleAndImport('src/inject/deviceGrants.ts');

	class HIDDevice {}
	Object.defineProperty(HIDDevice.prototype, 'vendorId', {
		configurable: true,
		get: () => 1,
	});
	Object.defineProperty(HIDDevice.prototype, 'productId', {
		configurable: true,
		get: () => 2,
	});
	Object.defineProperty(HIDDevice.prototype, 'productName', {
		configurable: true,
		get: () => 'x',
	});
	class HID {
		async getDevices() {
			return [new HIDDevice()];
		}
	}
	class HIDConnectionEvent {}
	const hid = new HID();

	mod.hookDevices(
		{
			global: {
				HID,
				HIDDevice,
				HIDConnectionEvent,
				Event: { prototype: {} },
				EventTarget: { prototype: { addEventListener() {} } },
			},
			wrap: makeWrap(),
			ask: async () => [{ key: '1|2|x|', services: [] }],
			nativeToString: () => 'function tampered() {}',
			salt: async () => null,
			error: makeError,
		},
		'hid',
		hid,
	);

	assert.deepEqual(await hid.getDevices(), []);
});
