import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualServiceWorkerRegistration,
				VirtualXPathResult,
			} from './src/vdom/WorkerGraphicsMediaApis.ts';`,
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

describe('src/vdom/WorkerGraphicsMediaApis.ts ServiceWorkerRegistration and XPathResult behavioral', () => {
	test('VirtualServiceWorkerRegistration handles update, unregister, updatefound, navigationPreload, and pushManager', async () => {
		const { VirtualServiceWorkerRegistration } = await loadModules();
		const reg = new VirtualServiceWorkerRegistration(
			'https://app.example/',
			'none',
		);

		assert.equal(reg.scope, 'https://app.example/');
		assert.equal(reg.updateViaCache, 'none');
		assert.equal(await reg.unregister(), false);
		assert.deepEqual(await reg.getNotifications(), []);
		assert.deepEqual(await reg.navigationPreload.getState(), {
			enabled: false,
			headerValue: 'true',
		});
		assert.equal(await reg.pushManager.getSubscription(), null);
		assert.equal(await reg.pushManager.permissionState(), 'denied');
		await assert.rejects(
			() => reg.pushManager.subscribe(),
			(err) => err.name === 'NotAllowedError',
		);

		let updated = false;
		let found = 0;
		reg._onUpdate = async () => {
			updated = true;
		};
		reg._onUnregister = async () => true;
		reg.onupdatefound = () => {
			found++;
		};
		assert.equal(await reg.update(), reg);
		assert.equal(updated, true);
		assert.equal(await reg.unregister(), true);
		reg._dispatchUpdateFound();
		assert.equal(found, 1);
	});

	test('VirtualXPathResult enforces resultType on getters and supports iteration and snapshots', async () => {
		const { VirtualXPathResult } = await loadModules();

		const numRes = new VirtualXPathResult(VirtualXPathResult.NUMBER_TYPE, {
			numberValue: 42,
		});
		assert.equal(numRes.numberValue, 42);
		assert.throws(
			() => numRes.stringValue,
			(err) => err.name === 'TypeError',
		);
		assert.throws(
			() => numRes.booleanValue,
			(err) => err.name === 'TypeError',
		);

		const strRes = new VirtualXPathResult(VirtualXPathResult.STRING_TYPE, {
			stringValue: 'hello',
		});
		assert.equal(strRes.stringValue, 'hello');

		const boolRes = new VirtualXPathResult(VirtualXPathResult.BOOLEAN_TYPE, {
			booleanValue: true,
		});
		assert.equal(boolRes.booleanValue, true);

		const nodes = [{ id: 'a' }, { id: 'b' }];
		const snap = new VirtualXPathResult(
			VirtualXPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
			{ nodes },
		);
		assert.equal(snap.snapshotLength, 2);
		assert.equal(snap.snapshotItem(0), nodes[0]);
		assert.equal(snap.snapshotItem(2), null);

		const iter = new VirtualXPathResult(
			VirtualXPathResult.ORDERED_NODE_ITERATOR_TYPE,
			{ nodes },
		);
		assert.equal(iter.iterateNext(), nodes[0]);
		assert.equal(iter.iterateNext(), nodes[1]);
		assert.equal(iter.iterateNext(), null);

		const single = new VirtualXPathResult(
			VirtualXPathResult.FIRST_ORDERED_NODE_TYPE,
			{ nodes },
		);
		assert.equal(single.singleNodeValue, nodes[0]);
	});
});
