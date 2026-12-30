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

test('trusted: manages policy state, worker bootstrap, injector hashes, and asParsed', async () => {
	const savedProto = Object.getOwnPropertyDescriptor(
		globalThis,
		'TrustedTypePolicy',
	);
	const savedFactory = Object.getOwnPropertyDescriptor(
		globalThis,
		'trustedTypes',
	);
	class FakePolicy {
		createHTML(v) {
			return `HTML:${v}`;
		}
		createScript(v) {
			return `SCRIPT:${v}`;
		}
		createScriptURL(v) {
			return `URL:${v}`;
		}
	}
	Object.defineProperty(globalThis, 'TrustedTypePolicy', {
		value: FakePolicy,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(globalThis, 'trustedTypes', {
		value: { createPolicy: () => new FakePolicy() },
		configurable: true,
		writable: true,
	});

	let mod;
	try {
		mod = await bundleAndImport('src/inject/trusted.ts');
	} finally {
		if (savedProto)
			Object.defineProperty(globalThis, 'TrustedTypePolicy', savedProto);
		else delete globalThis.TrustedTypePolicy;
		if (savedFactory)
			Object.defineProperty(globalThis, 'trustedTypes', savedFactory);
		else delete globalThis.trustedTypes;
	}

	assert.deepEqual(mod.TRUSTED_KINDS, [
		'TrustedHTML',
		'TrustedScript',
		'TrustedScriptURL',
	]);
	assert.equal(mod.trustedTypesUsed(), false);
	assert.equal(mod.trustedHTML('<p/>'), '<p/>');
	assert.equal(mod.trustedScript('1+1'), '1+1');
	assert.equal(mod.trustedScriptURL('/a.js'), '/a.js');
	assert.equal(mod.trustedWorker('"k"', '{}'), '');
	assert.equal(mod.trustedFunction(globalThis, ['x'], 'return x;'), null);

	const policy = new FakePolicy();
	assert.equal(mod.useTrustedTypes('stomp-test', policy), 'stomp-test');
	assert.equal(mod.trustedTypesUsed(), true);
	assert.equal(mod.trustedHTML('<p/>'), 'HTML:<p/>');
	assert.equal(mod.trustedScript('1+1'), 'SCRIPT:1+1');
	assert.equal(mod.trustedScriptURL('/a.js'), 'URL:/a.js');
	assert.match(mod.trustedWorker('"k"', '{}'), /"stomp-test"/);

	// Second call keeps first policy name.
	assert.equal(mod.useTrustedTypes('other-name'), 'stomp-test');

	// Injector markup hash tracking (including non-ASCII UTF-8).
	const css = '<style>.a::after{content:"café"}</style>';
	assert.equal(mod.isOwnInjector(css), false);
	mod.markOwnInjector(css);
	assert.equal(mod.isOwnInjector(css), true);
	assert.equal(mod.isOwnInjector('<style>.b{}</style>'), false);

	// asParsed restores previous state even on throw.
	const el1 = {};
	const el2 = {};
	assert.equal(mod.isParsed(el1), false);
	assert.throws(() => {
		mod.asParsed(el1, () => {
			assert.equal(mod.isParsed(el1), true);
			mod.asParsed(el2, () => {
				assert.equal(mod.isParsed(el2), true);
				assert.equal(mod.isParsed(el1), false);
				throw new Error('boom');
			});
		});
	}, /boom/);
	assert.equal(mod.isParsed(el1), false);
	assert.equal(mod.isParsed(el2), false);
});

test('violationDispatch: dispatches trusted view to on-handler and restores handler afterward', async () => {
	const { dispatchAsTrusted } = await bundleAndImport(
		'src/inject/violationDispatch.ts',
	);
	class FakeEvent {
		constructor(type) {
			this.type = type;
			this.isTrusted = false;
			this.stopped = false;
		}
		stopPropagation() {
			this.stopped = true;
		}
	}
	const fakeGlobal = {
		Event: FakeEvent,
	};
	const proxyModule = {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
	const views = new WeakMap();
	const seen = [];
	const origHandler = (event) => {
		seen.push({ isTrusted: event.isTrusted, type: event.type });
		event.stopPropagation();
	};
	const target = { onsecuritypolicyviolation: origHandler };
	const realEvent = new FakeEvent('securitypolicyviolation');

	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		(evt) => {
			target.onsecuritypolicyviolation(evt);
		},
		target,
		[target],
		realEvent,
	);

	assert.deepEqual(seen, [
		{ isTrusted: true, type: 'securitypolicyviolation' },
	]);
	assert.equal(realEvent.stopped, true);
	assert.equal(target.onsecuritypolicyviolation, origHandler);
});
