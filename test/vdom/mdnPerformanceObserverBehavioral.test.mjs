import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					createVirtualPerformanceEntry,
					VirtualPerformanceObserverEntryList,
					VirtualPerformanceObserver,
				} from './src/vdom/mdnCssomObservers.ts';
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

test('VirtualPerformanceObserver validates observe options, filters entries, and supports deferred takeRecords', async () => {
	const {
		createVirtualPerformanceEntry,
		VirtualPerformanceObserverEntryList,
		VirtualPerformanceObserver,
	} = await loadModule();

	assert.ok(VirtualPerformanceObserver.supportedEntryTypes.includes('mark'));
	assert.ok(
		VirtualPerformanceObserver.supportedEntryTypes.includes('resource'),
	);

	const e1 = createVirtualPerformanceEntry('boot', 'mark', 10, 0);
	const e2 = createVirtualPerformanceEntry('load', 'measure', 10, 25);
	const e3 = createVirtualPerformanceEntry('app.js', 'resource', 15, 50);
	assert.equal(Object.isFrozen(e1), true);
	assert.deepEqual(e2.toJSON(), {
		name: 'load',
		entryType: 'measure',
		startTime: 10,
		duration: 25,
	});

	const list = new VirtualPerformanceObserverEntryList([e1, e2, e3]);
	assert.equal(list.getEntries().length, 3);
	assert.deepEqual(list.getEntriesByType('mark'), [e1]);
	assert.deepEqual(list.getEntriesByName('load', 'measure'), [e2]);
	assert.deepEqual(list.getEntriesByName('load', 'mark'), []);

	assert.throws(() => new VirtualPerformanceObserver(null), TypeError);

	const batches = [];
	const obs = new VirtualPerformanceObserver((entryList) => {
		batches.push(entryList.getEntries());
	});
	assert.throws(() => obs.observe({}), TypeError);
	assert.throws(
		() => obs.observe({ entryTypes: ['mark'], type: 'measure' }),
		TypeError,
	);

	obs.observe({ type: 'mark' });
	assert.throws(() => obs.observe({ entryTypes: ['measure'] }), TypeError);

	// Immediate notification filters to observed type
	obs.notifyEntries([e1, e2, e3]);
	assert.equal(batches.length, 1);
	assert.deepEqual(batches[0], [e1]);

	// Deferred notification queues for takeRecords()
	obs.notifyEntries([e1, e2], { defer: true });
	assert.equal(batches.length, 1);
	assert.deepEqual(obs.takeRecords(), [e1]);
	assert.deepEqual(obs.takeRecords(), []);

	// disconnect() resets mode so entryTypes is allowed again
	obs.disconnect();
	obs.observe({ entryTypes: ['resource'] });
	obs.notifyEntries([e1, e3]);
	assert.equal(batches.length, 2);
	assert.deepEqual(batches[1], [e3]);
});
