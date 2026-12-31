import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualVisualViewport,
					VirtualMediaDevices,
					VirtualBatteryManager,
					VirtualCredentialsContainer,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualVisualViewport reflects live width/height getters and dispatches events', async () => {
	const { VirtualVisualViewport } = await loadModule();
	let w = 800;
	let h = 600;
	const vv = new VirtualVisualViewport(
		() => w,
		() => h,
	);
	assert.equal(vv.width, 800);
	assert.equal(vv.height, 600);
	assert.equal(vv.scale, 1);

	w = 1024;
	h = 768;
	assert.equal(vv.width, 1024);
	assert.equal(vv.height, 768);

	let resized = 0;
	vv.onresize = () => {
		resized++;
	};
	vv.dispatchEvent({ type: 'resize' });
	assert.equal(resized, 1);
});

test('VirtualMediaDevices, VirtualBatteryManager, and VirtualCredentialsContainer expose spec defaults', async () => {
	const {
		VirtualMediaDevices,
		VirtualBatteryManager,
		VirtualCredentialsContainer,
	} = await loadModule();

	const md = new VirtualMediaDevices();
	assert.deepEqual(await md.enumerateDevices(), []);
	assert.equal(md.getSupportedConstraints().echoCancellation, true);
	await assert.rejects(() => md.getUserMedia(), { name: 'NotFoundError' });
	await assert.rejects(() => md.getDisplayMedia(), { name: 'NotAllowedError' });

	const bm = new VirtualBatteryManager();
	assert.equal(bm.charging, true);
	assert.equal(bm.chargingTime, 0);
	assert.equal(bm.dischargingTime, Infinity);
	assert.equal(bm.level, 1);

	const creds = new VirtualCredentialsContainer();
	assert.equal(await creds.get(), null);
	assert.equal(await creds.create(), null);
	const token = { id: 'c1' };
	assert.equal(await creds.store(token), token);
	assert.equal(await creds.preventSilentAccess(), undefined);
});
