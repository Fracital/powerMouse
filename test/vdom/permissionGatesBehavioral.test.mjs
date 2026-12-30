import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function makeCtx(overrides = {}) {
	return {
		global: globalThis,
		wrap: (fn) => fn,
		allowed: () => true,
		browserRefuses: () => false,
		siteState: () => 'prompt',
		request: async () => ({ call: true, settle: async () => {} }),
		direct: async () => true,
		error: (message, name) => Object.assign(new Error(message), { name }),
		base: () => 'https://example.test/',
		route: (url) => `https://proxy.test/${url.href}`,
		site: 'https://example.test',
		browserNotifications: () => 'default',
		onOpen: () => {},
		...overrides,
	};
}

test('permissionGates: gatedCall enforces allow, browserRefuses, settle, and queryLocalFonts', async () => {
	const { gatedCall } = await bundleAndImport('src/inject/permissionGates.ts');
	const settled = [];
	const okCtx = makeCtx({
		request: async () => ({
			call: true,
			settle: async (val) => settled.push(val),
		}),
	});
	assert.equal(
		await gatedCall(okCtx, 'getScreenDetails', () => 'screens', null, []),
		'screens',
	);
	assert.deepEqual(settled, [true]);

	const deniedCtx = makeCtx({
		request: async () => ({ call: false, dismissed: false }),
	});
	await assert.rejects(
		() => gatedCall(deniedCtx, 'requestMIDIAccess', () => 'midi', null, []),
		(err) => err.name === 'NotAllowedError',
	);
	assert.deepEqual(
		await gatedCall(deniedCtx, 'queryLocalFonts', () => ['font'], null, []),
		[],
	);

	const blockedCtx = makeCtx({
		allowed: () => false,
		browserRefuses: () => true,
	});
	assert.equal(
		await gatedCall(blockedCtx, 'getDisplayMedia', () => 'native', null, []),
		'native',
	);
});

test('permissionGates: persistCall and legacyUserMedia enforce checks and forward callbacks', async () => {
	const { persistCall, legacyUserMedia } = await bundleAndImport(
		'src/inject/permissionGates.ts',
	);

	assert.equal(
		await persistCall(
			makeCtx({ siteState: () => 'granted' }),
			false,
			async () => true,
			null,
			[],
		),
		true,
	);
	assert.equal(
		await persistCall(
			makeCtx({ siteState: () => 'prompt' }),
			false,
			async () => true,
			null,
			[],
		),
		false,
	);
	assert.equal(
		await persistCall(
			makeCtx({ direct: async () => false }),
			true,
			async () => true,
			null,
			[],
		),
		false,
	);

	const ctx = makeCtx();
	assert.throws(
		() =>
			legacyUserMedia(
				ctx,
				'getUserMedia',
				async () => {},
				() => {},
				globalThis.navigator,
				[{}],
			),
		TypeError,
	);
	assert.throws(
		() =>
			legacyUserMedia(
				ctx,
				'getUserMedia',
				async () => {},
				() => {},
				globalThis.navigator,
				[{}, 'bad', () => {}],
			),
		TypeError,
	);

	const ok = await new Promise((resolve, reject) => {
		legacyUserMedia(
			ctx,
			'getUserMedia',
			async () => 'stream-ok',
			() => {},
			globalThis.navigator,
			[{ audio: true }, resolve, reject],
		);
	});
	assert.equal(ok, 'stream-ok');
});

test('permissionGates: mediaKeyConfigs strips required identifiers/persistence and downgrades optional', async () => {
	const { mediaKeyConfigs } = await bundleAndImport(
		'src/inject/permissionGates.ts',
	);
	let received = null;
	const target = (keySystem, configs) => {
		received = { keySystem, configs };
		return 'ok';
	};

	mediaKeyConfigs(makeCtx(), target, null, [
		'com.widevine.alpha',
		[
			{ distinctiveIdentifier: 'required' },
			{ persistentState: 'required' },
			{ sessionTypes: ['persistent-license'] },
			{
				initDataTypes: ['cenc'],
				sessionTypes: ['temporary'],
				distinctiveIdentifier: 'optional',
				persistentState: 'optional',
			},
		],
	]);
	assert.equal(received.configs.length, 1);
	assert.equal(received.configs[0].distinctiveIdentifier, 'not-allowed');
	assert.equal(received.configs[0].persistentState, 'not-allowed');

	mediaKeyConfigs(makeCtx(), target, null, [
		'com.widevine.alpha',
		[{ distinctiveIdentifier: 'required' }],
	]);
	assert.deepEqual(received.configs, [{ initDataTypes: ['none'] }]);
});
