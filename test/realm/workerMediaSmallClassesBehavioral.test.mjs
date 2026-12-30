import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualEvent } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualVisualViewport,
					VirtualBatteryManager,
					VirtualCredentialsContainer,
					VirtualNetworkInformation,
				} from './src/vdom/WorkerGraphicsMediaApis.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WorkerGraphicsMediaApis.ts viewport/battery/credentials/network behavioral', () => {
	test('VirtualVisualViewport reads dynamic dimensions and fires resize/scroll/scrollend handlers', async () => {
		const { VirtualEvent, VirtualVisualViewport } = await loadModules();
		let w = 1280;
		let h = 720;
		const vv = new VirtualVisualViewport(
			() => w,
			() => h,
		);

		assert.equal(vv.width, 1280);
		assert.equal(vv.height, 720);
		assert.equal(vv.scale, 1);

		const fired = [];
		vv.onresize = (ev) => fired.push(ev.type);
		vv.onscroll = (ev) => fired.push(ev.type);
		vv.onscrollend = (ev) => fired.push(ev.type);

		w = 800;
		h = 600;
		assert.equal(vv.width, 800);
		assert.equal(vv.height, 600);
		vv.dispatchEvent(new VirtualEvent('resize'));
		vv.dispatchEvent(new VirtualEvent('scroll'));
		vv.dispatchEvent(new VirtualEvent('scrollend'));
		assert.deepEqual(fired, ['resize', 'scroll', 'scrollend']);
	});

	test('VirtualBatteryManager, VirtualCredentialsContainer, and VirtualNetworkInformation expose defaults and event handlers', async () => {
		const {
			VirtualEvent,
			VirtualBatteryManager,
			VirtualCredentialsContainer,
			VirtualNetworkInformation,
		} = await loadModules();

		const bat = new VirtualBatteryManager();
		assert.equal(bat.charging, true);
		assert.equal(bat.level, 1);
		assert.equal(bat.dischargingTime, Infinity);
		let levelChanged = false;
		bat.onlevelchange = () => {
			levelChanged = true;
		};
		bat.dispatchEvent(new VirtualEvent('levelchange'));
		assert.equal(levelChanged, true);

		const creds = new VirtualCredentialsContainer();
		const token = { id: 'u1' };
		assert.equal(await creds.get(), null);
		assert.equal(await creds.create(), null);
		assert.equal(await creds.store(token), token);
		assert.equal(await creds.preventSilentAccess(), undefined);

		const net = new VirtualNetworkInformation();
		assert.equal(net.effectiveType, '4g');
		assert.equal(net.downlink, 10);
		assert.equal(net.rtt, 50);
		assert.equal(net.saveData, false);
		assert.equal(net.type, 'wifi');
		let netChanged = false;
		net.onchange = () => {
			netChanged = true;
		};
		net.dispatchEvent(new VirtualEvent('change'));
		assert.equal(netChanged, true);
	});
});
