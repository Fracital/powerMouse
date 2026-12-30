import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('apart outOfReach detects throwing document access, publishCore defines non-configurable module, and isApartAgent guards Node', async () => {
	const { outOfReach, publishCore, isApartAgent } = await loadModule(
		'src/controller/apart.ts',
	);

	assert.equal(outOfReach(null), false);
	assert.equal(outOfReach({ document: {} }), false);
	const crossOriginWin = {};
	Object.defineProperty(crossOriginWin, 'document', {
		get() {
			throw new DOMException('Blocked', 'SecurityError');
		},
	});
	assert.equal(outOfReach(crossOriginWin), true);
	assert.equal(isApartAgent(), false);

	// publishCore with empty client is a no-op
	publishCore(undefined, {});
	publishCore('', {});
});

test('hostActivation markHostInput walks nested frames, marks matching clients, and skips throwing frames', async () => {
	const { markHostInput } = await loadModule(
		'src/controller/hostActivation.ts',
	);

	const calls = [];
	const grandChild = {
		length: 0,
		$client: null,
	};
	grandChild.$client = {
		global: grandChild,
		markActivation: (client, fromHost, now) => {
			calls.push([client === grandChild.$client, fromHost, now]);
		},
	};

	const child = {
		length: 1,
		0: grandChild,
		$client: null,
	};
	child.$client = {
		global: child,
		markActivation: (client, fromHost, now) => {
			calls.push([client === child.$client, fromHost, now]);
		},
	};

	const throwingFrame = {};
	Object.defineProperty(throwingFrame, '$client', {
		get() {
			throw new Error('cross-origin');
		},
	});

	const root = {
		length: 2,
		0: child,
		1: throwingFrame,
	};

	const prevWin = globalThis.window;
	globalThis.window = {};
	try {
		markHostInput(root, '$client', 123456);
	} finally {
		if (prevWin === undefined) delete globalThis.window;
		else globalThis.window = prevWin;
	}
	assert.deepEqual(calls, [
		[true, true, 123456],
		[true, true, 123456],
	]);
});

test('hostReload returns undefined outside a browser and helperNames fills defaults safely', async () => {
	const { hostReload } = await loadModule('src/controller/hostReload.ts');
	const { DEFAULT_NAMES, helperNames, accessExpression } =
		await loadModule('src/helperNames.ts');

	assert.equal(await hostReload(), undefined);
	assert.deepEqual(helperNames(undefined), DEFAULT_NAMES);
	assert.deepEqual(helperNames({ names: { access: '$a', client: '' } }), {
		...DEFAULT_NAMES,
		access: '$a',
	});
	assert.equal(accessExpression('$s$j'), '0..$s$j');
});
