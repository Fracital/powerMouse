import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { gatedCall, persistCall, legacyUserMedia, mediaKeyConfigs } =
	await loadModule('src/inject/permissionGates.ts');
const { hookDevices } = await loadModule('src/inject/deviceGrants.ts');

function makeContext(overrides = {}) {
	return {
		global: globalThis,
		wrap: (fn, handler) =>
			function (...args) {
				return handler(fn, this, args);
			},
		allowed: () => true,
		browserRefuses: () => false,
		siteState: () => 'prompt',
		request: async () => ({ call: false, dismissed: false, blocked: false }),
		direct: async () => true,
		error: (message, name) => {
			const err = new Error(message);
			err.name = name;
			return err;
		},
		base: () => 'https://origin.example/',
		route: (url) => url.href,
		site: 'https://origin.example',
		browserNotifications: () => 'default',
		onOpen: () => {},
		...overrides,
	};
}

describe('src/inject/permissionGates', () => {
	test('mediaKeyConfigs drops persistent/required configs and downgrades optional ones', () => {
		const ctx = makeContext();
		let forwarded = null;
		const target = (keySystem, configs) => {
			forwarded = { keySystem, configs };
			return 'ok';
		};

		const result = mediaKeyConfigs(ctx, target, null, [
			'com.widevine.alpha',
			[
				{
					initDataTypes: ['cenc'],
					distinctiveIdentifier: 'required',
					sessionTypes: ['temporary'],
				},
				{
					initDataTypes: ['cenc'],
					sessionTypes: ['persistent-license'],
				},
				{
					initDataTypes: ['cenc'],
					distinctiveIdentifier: 'optional',
					persistentState: 'optional',
					sessionTypes: ['temporary'],
				},
			],
		]);
		assert.equal(result, 'ok');
		assert.equal(forwarded.keySystem, 'com.widevine.alpha');
		assert.deepEqual(forwarded.configs, [
			{
				initDataTypes: ['cenc'],
				distinctiveIdentifier: 'not-allowed',
				persistentState: 'not-allowed',
				sessionTypes: ['temporary'],
			},
		]);

		mediaKeyConfigs(ctx, target, null, [
			'com.widevine.alpha',
			[{ persistentState: 'required' }],
		]);
		assert.deepEqual(forwarded.configs, [{ initDataTypes: ['none'] }]);
	});

	test('gatedCall enforces refusals, empty array for queryLocalFonts, and settle on grant', async () => {
		let settled = null;
		const deniedCtx = makeContext({
			allowed: () => false,
			browserRefuses: () => false,
		});
		await assert.rejects(
			() => gatedCall(deniedCtx, 'getScreenDetails', () => 'bad', null, []),
			{ name: 'NotAllowedError', message: 'Permission denied.' },
		);
		assert.deepEqual(
			await gatedCall(deniedCtx, 'queryLocalFonts', () => ['Arial'], null, []),
			[],
		);

		const allowedCtx = makeContext({
			request: async () => ({
				call: true,
				settle: async (granted) => {
					settled = granted;
				},
			}),
		});
		const out = await gatedCall(
			allowedCtx,
			'requestMIDIAccess',
			async () => 'midi-ok',
			null,
			[],
		);
		assert.equal(out, 'midi-ok');
		assert.equal(settled, true);
	});

	test('persistCall gates persisted() and persist() by site state', async () => {
		const promptCtx = makeContext({
			siteState: () => 'prompt',
			direct: async () => false,
		});
		assert.equal(
			await persistCall(promptCtx, false, async () => true, null, []),
			false,
		);
		assert.equal(
			await persistCall(promptCtx, true, async () => true, null, []),
			false,
		);

		const grantedCtx = makeContext({
			siteState: () => 'granted',
		});
		assert.equal(
			await persistCall(grantedCtx, false, async () => true, null, []),
			true,
		);
	});

	test('legacyUserMedia validates argument count and callback types on navigator', () => {
		const fakeNavigator = {};
		const ctx = makeContext({
			global: { navigator: fakeNavigator, TypeError },
		});
		assert.throws(
			() =>
				legacyUserMedia(
					ctx,
					'getUserMedia',
					async () => null,
					() => null,
					fakeNavigator,
					[{}],
				),
			/3 arguments required, but only 1 present/,
		);
		assert.throws(
			() =>
				legacyUserMedia(
					ctx,
					'getUserMedia',
					async () => null,
					() => null,
					fakeNavigator,
					[{}, 'nope', () => {}],
				),
			/parameter 2 is not of type 'Function'/,
		);
		assert.throws(
			() =>
				legacyUserMedia(
					ctx,
					'getUserMedia',
					async () => null,
					() => null,
					fakeNavigator,
					[{}, () => {}, 'nope'],
				),
			/parameter 3 is not of type 'Function'/,
		);
	});
});

describe('src/inject/deviceGrants', () => {
	test('hookDevices exits cleanly when realm lacks device prototypes', () => {
		assert.doesNotThrow(() =>
			hookDevices(
				{
					global: {},
					wrap: (fn) => fn,
					ask: async () => [],
					nativeToString: () => '',
					salt: async () => null,
					error: (message, name) => new Error(`${name}: ${message}`),
				},
				'usb',
				new EventTarget(),
			),
		);
	});

	test('hookDevices filters getDevices results to worker-granted keys when getters are native', async () => {
		const deviceA = { id: 'a' };
		const deviceB = { id: 'b' };
		const fields = [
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
		const nativeNames = new WeakMap();
		const makeNative = (name, fn) => {
			nativeNames.set(fn, `function ${name}() { [native code] }`);
			return fn;
		};
		class FakeUSBDevice {}
		for (const field of fields) {
			Reflect.defineProperty(FakeUSBDevice.prototype, field, {
				get: makeNative(`get ${field}`, function () {
					return field === 'vendorId' ? (this === deviceA ? 1 : 2) : 'x';
				}),
				configurable: true,
			});
		}
		class FakeUSB {
			async getDevices() {
				return [deviceA, deviceB];
			}
		}
		class FakeUSBConnectionEvent {}
		Reflect.defineProperty(FakeUSBConnectionEvent.prototype, 'device', {
			get: makeNative('get device', () => null),
			configurable: true,
		});

		const grantedKey = `1|${'x|'.repeat(10)}`;
		const usb = new FakeUSB();
		hookDevices(
			{
				global: {
					USB: FakeUSB,
					USBDevice: FakeUSBDevice,
					USBConnectionEvent: FakeUSBConnectionEvent,
					Event,
					EventTarget,
				},
				wrap: (fn, handler) =>
					function (...args) {
						return handler(fn, this, args);
					},
				ask: async () => [{ key: grantedKey, services: [] }],
				nativeToString() {
					return nativeNames.get(this) ?? '';
				},
				salt: async () => null,
				error: (message, name) => new Error(`${name}: ${message}`),
				browserRefuses: () => true,
			},
			'usb',
			usb,
		);

		const filtered = await usb.getDevices();
		assert.deepEqual(filtered, [deviceA]);
	});
});
