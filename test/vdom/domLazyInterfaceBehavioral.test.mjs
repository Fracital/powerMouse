import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleLazyInterface() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/lazyInterface.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeClient(initialProps) {
	const global = { ...initialProps };
	return {
		global,
		lazyGlobals: new Map(),
		globalKeyAfter: new Map(),
	};
}

test('lazyInterface records key order, resolves on first read, and settles as data property', async () => {
	const { lazyInterface } = await bundleLazyInterface();
	const client = makeClient({ Alpha: 1, Beta: 2, Gamma: 3 });

	let made = 0;
	const iface = { tag: 'beta-iface' };
	lazyInterface(client, 'Beta', () => {
		made++;
		return iface;
	});

	assert.equal(client.globalKeyAfter.get('Beta'), 'Alpha');
	assert.equal(client.lazyGlobals.has('Beta'), true);
	assert.equal(made, 0);

	// First read invokes make() and converts to a writable, non-enumerable, configurable data property
	assert.equal(client.global.Beta, iface);
	assert.equal(made, 1);
	assert.equal(client.lazyGlobals.has('Beta'), false);

	const desc = Object.getOwnPropertyDescriptor(client.global, 'Beta');
	assert.equal(desc.value, iface);
	assert.equal(desc.writable, true);
	assert.equal(desc.enumerable, false);
	assert.equal(desc.configurable, true);

	// Subsequent read does not re-invoke make()
	assert.equal(client.global.Beta, iface);
	assert.equal(made, 1);
});

test('lazyInterface deletes property when make returns undefined or throws', async () => {
	const { lazyInterface } = await bundleLazyInterface();
	const client = makeClient({ Missing: 1, Broken: 2 });

	lazyInterface(client, 'Missing', () => undefined);
	lazyInterface(client, 'Broken', () => {
		throw new Error('unsupported');
	});

	assert.equal(client.global.Missing, undefined);
	assert.equal('Missing' in client.global, false);
	assert.equal(client.lazyGlobals.has('Missing'), false);

	assert.equal(client.global.Broken, undefined);
	assert.equal('Broken' in client.global, false);
	assert.equal(client.lazyGlobals.has('Broken'), false);
});

test('lazyInterface handles set before read and manual settle callback without calling make', async () => {
	const { lazyInterface } = await bundleLazyInterface();
	const client = makeClient({ Target: 1, Manual: 2 });

	let targetMade = false;
	lazyInterface(client, 'Target', () => {
		targetMade = true;
		return 'from-make';
	});
	client.global.Target = 'user-value';
	assert.equal(client.global.Target, 'user-value');
	assert.equal(targetMade, false);
	assert.equal(client.lazyGlobals.has('Target'), false);

	let manualMade = false;
	const settleManual = lazyInterface(client, 'Manual', () => {
		manualMade = true;
		return 'from-make';
	});
	settleManual('pre-built');
	settleManual('ignored-second');
	assert.equal(client.global.Manual, 'pre-built');
	assert.equal(manualMade, false);
	assert.equal(client.lazyGlobals.has('Manual'), false);
});

test('lazyInterface resolver respects page deletion or redefinition', async () => {
	const { lazyInterface } = await bundleLazyInterface();
	const client = makeClient({ Redefined: 1, Deleted: 2 });

	let redMade = false;
	lazyInterface(client, 'Redefined', () => {
		redMade = true;
		return 'stale';
	});
	const redResolve = client.lazyGlobals.get('Redefined');
	Object.defineProperty(client.global, 'Redefined', {
		value: 'page-own',
		configurable: true,
	});
	redResolve();
	assert.equal(redMade, false);
	assert.equal(client.global.Redefined, 'page-own');
	assert.equal(client.lazyGlobals.has('Redefined'), false);

	let delMade = false;
	lazyInterface(client, 'Deleted', () => {
		delMade = true;
		return 'stale';
	});
	const delResolve = client.lazyGlobals.get('Deleted');
	delete client.global.Deleted;
	delResolve();
	assert.equal(delMade, false);
	assert.equal('Deleted' in client.global, false);
	assert.equal(client.lazyGlobals.has('Deleted'), false);
});
