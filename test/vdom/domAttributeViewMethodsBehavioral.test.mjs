import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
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

function makeContext() {
	class FakeAttr {
		constructor(name, ownerElement = null) {
			this.name = name;
			this.ownerElement = ownerElement;
		}
	}
	const nativeCalls = [];
	const hookedCalls = [];
	const emptyMap = { tag: 'empty' };
	const realMap = { tag: 'real' };
	const owner = { tag: 'owner' };

	const nativeNamedNodeMap = {
		item(...args) {
			nativeCalls.push({ method: 'item', map: this, args });
			return 'native-item';
		},
		getNamedItem(...args) {
			nativeCalls.push({ method: 'getNamedItem', map: this, args });
			return args[0] === 'id' ? { name: 'id' } : null;
		},
		getNamedItemNS(...args) {
			nativeCalls.push({ method: 'getNamedItemNS', map: this, args });
			return { ns: args[0], local: args[1] };
		},
		removeNamedItem(...args) {
			nativeCalls.push({ method: 'removeNamedItem', map: this, args });
			return this === emptyMap ? 'not-found' : 'removed';
		},
		removeNamedItemNS(...args) {
			nativeCalls.push({ method: 'removeNamedItemNS', map: this, args });
			return this === emptyMap ? 'not-found' : 'removed';
		},
		setNamedItem(...args) {
			nativeCalls.push({ method: 'setNamedItem', map: this, args });
			return 'native-set';
		},
		setNamedItemNS(...args) {
			nativeCalls.push({ method: 'setNamedItemNS', map: this, args });
			return 'native-set-ns';
		},
	};

	const context = {
		isMarkerOn: (_el, name) => String(name).startsWith('__m:'),
		isHiddenOn: (_el, name) => name === 'hidden-type',
		empty: () => emptyMap,
		attributeName: (_el, name) => String(name).toLowerCase(),
		Attr: FakeAttr,
		nativeNamedNodeMap,
		setNamedItems: {
			setAttributeNode(attr) {
				hookedCalls.push({ method: 'setAttributeNode', thisVal: this, attr });
				return 'hooked-set';
			},
			setAttributeNodeNS(attr) {
				hookedCalls.push({ method: 'setAttributeNodeNS', thisVal: this, attr });
				return 'hooked-set-ns';
			},
		},
	};

	const view = {
		map: realMap,
		owner,
		visible: () => [{ name: 'a' }, { name: 'b' }],
		named: (name) => (name === 'data-x' ? { name: 'data-x' } : undefined),
	};

	return {
		FakeAttr,
		context,
		view,
		owner,
		emptyMap,
		realMap,
		nativeCalls,
		hookedCalls,
	};
}

test('attributeViewMethods handles item, getNamedItem, getNamedItemNS, removeNamedItem, and removeNamedItemNS', async () => {
	const { attributeViewMethods } = await bundleAndImport(
		'src/inject/dom/attributeViewMethods.ts',
	);
	const env = makeContext();
	const methods = attributeViewMethods(env.context);

	// item: 0 args -> native; index -> visible array with null OOB.
	assert.equal(methods.item(env.view, [], 'item'), 'native-item');
	assert.deepEqual(methods.item(env.view, [1], 'item'), { name: 'b' });
	assert.equal(methods.item(env.view, [5], 'item'), null);

	// getNamedItem: marker/hidden -> null; native hit; fallback named().
	assert.equal(
		methods.getNamedItem(env.view, ['__m:src'], 'getNamedItem'),
		null,
	);
	assert.equal(
		methods.getNamedItem(env.view, ['hidden-type'], 'getNamedItem'),
		null,
	);
	assert.deepEqual(methods.getNamedItem(env.view, ['id'], 'getNamedItem'), {
		name: 'id',
	});
	assert.deepEqual(methods.getNamedItem(env.view, ['DATA-X'], 'getNamedItem'), {
		name: 'data-x',
	});

	// getNamedItemNS: hides marker/hidden only in null/empty namespace.
	assert.equal(
		methods.getNamedItemNS(env.view, [null, '__m:href'], 'getNamedItemNS'),
		null,
	);
	assert.equal(
		methods.getNamedItemNS(env.view, ['', 'hidden-type'], 'getNamedItemNS'),
		null,
	);
	assert.deepEqual(
		methods.getNamedItemNS(
			env.view,
			['http://www.w3.org/1999/xlink', 'hidden-type'],
			'getNamedItemNS',
		),
		{ ns: 'http://www.w3.org/1999/xlink', local: 'hidden-type' },
	);

	// removeNamedItem / removeNamedItemNS: unseen uses emptyMap.
	assert.equal(
		methods.removeNamedItem(env.view, ['__m:src'], 'removeNamedItem'),
		'not-found',
	);
	assert.equal(
		methods.removeNamedItem(env.view, ['id'], 'removeNamedItem'),
		'removed',
	);
	assert.equal(
		methods.removeNamedItemNS(
			env.view,
			[null, 'hidden-type'],
			'removeNamedItemNS',
		),
		'not-found',
	);
	assert.equal(
		methods.removeNamedItemNS(
			env.view,
			['ns', 'hidden-type'],
			'removeNamedItemNS',
		),
		'removed',
	);
});

test('attributeViewMethods routes owned/free Attr nodes to hooked setters and others to native', async () => {
	const { attributeViewMethods } = await bundleAndImport(
		'src/inject/dom/attributeViewMethods.ts',
	);
	const env = makeContext();
	const methods = attributeViewMethods(env.context);

	const freeAttr = new env.FakeAttr('href', null);
	const ownAttr = new env.FakeAttr('src', env.owner);
	const foreignAttr = new env.FakeAttr('src', { tag: 'other' });

	assert.equal(
		methods.setNamedItem(env.view, [freeAttr], 'setNamedItem'),
		'hooked-set',
	);
	assert.equal(
		methods.setNamedItemNS(env.view, [ownAttr], 'setNamedItemNS'),
		'hooked-set-ns',
	);
	assert.equal(env.hookedCalls.length, 2);
	assert.equal(env.hookedCalls[0].thisVal, env.owner);
	assert.equal(env.hookedCalls[1].thisVal, env.owner);

	// Non-Attr and foreign-owned Attr delegate to native map method.
	assert.equal(
		methods.setNamedItem(env.view, ['not-an-attr'], 'setNamedItem'),
		'native-set',
	);
	assert.equal(
		methods.setNamedItemNS(env.view, [foreignAttr], 'setNamedItemNS'),
		'native-set-ns',
	);
	assert.equal(env.nativeCalls.length, 2);
});
