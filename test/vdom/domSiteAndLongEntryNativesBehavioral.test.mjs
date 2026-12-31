import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSite() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/site.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-rewriter',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/rewriter$/ }, () => ({
						path: 'stub-rewriter',
						namespace: 'stub-rewriter',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rewriter' }, () => ({
						contents: `
							export function getDomain(host) {
								if (host.endsWith('.github.io')) {
									const parts = host.split('.');
									return parts.length >= 3 ? parts.slice(-3).join('.') : host;
								}
								if (host === '127.0.0.1' || host === 'localhost') return null;
								const parts = host.split('.');
								return parts.length >= 2 ? parts.slice(-2).join('.') : null;
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

async function bundleLongEntryNatives() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/longEntryNatives.ts')],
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

test('siteKeyOf normalizes blob URLs, private PSL domains, IPs, ports, and opaque origins', async () => {
	const { siteKeyOf } = await bundleSite();

	assert.equal(
		siteKeyOf('https://a.sub.example.com:8443/path?x=1'),
		'https://example.com:8443',
	);
	assert.equal(
		siteKeyOf('https://user1.github.io/page'),
		'https://user1.github.io:',
	);
	assert.notEqual(
		siteKeyOf('https://user1.github.io/'),
		siteKeyOf('https://user2.github.io/'),
	);
	assert.equal(
		siteKeyOf('blob:https://app.example.com/1234'),
		'https://example.com:',
	);
	assert.equal(
		siteKeyOf('blob:https://other.example.org:8443/5678'),
		'https://example.org:8443',
	);
	assert.equal(siteKeyOf('blob:null/1234'), null);
	assert.equal(siteKeyOf('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
	assert.equal(siteKeyOf('data:text/html,hi'), null);
	assert.equal(siteKeyOf('about:blank'), null);
});

test('longEntryNatives snapshots DOM/performance accessors and handles absent globals', async () => {
	// Absent globals produce undefined exports without throwing.
	const absent = await bundleLongEntryNatives();
	assert.equal(absent.nativeContentWindow, undefined);
	assert.equal(absent.nativeQuery, undefined);
	assert.equal(absent.nativeContentType, undefined);
	assert.equal(absent.nativeGetAttribute, undefined);

	// Present globals are snapshotted at module load before later mutation.
	const saved = {
		PerformanceEntry: globalThis.PerformanceEntry,
		Window: globalThis.Window,
		HTMLIFrameElement: globalThis.HTMLIFrameElement,
		Document: globalThis.Document,
		Element: globalThis.Element,
	};
	const savedFrameEl = Reflect.getOwnPropertyDescriptor(
		globalThis,
		'frameElement',
	);

	class FakePerfEntry {
		get name() {
			return 'entry-name';
		}
	}
	class FakeWindow {}
	class FakeIFrame {
		get contentWindow() {
			return 'cw';
		}
	}
	const qsa = () => ['el'];
	class FakeDoc {
		get contentType() {
			return 'text/html';
		}
	}
	FakeDoc.prototype.querySelectorAll = qsa;
	const getAttr = () => 'attr';
	class FakeEl {}
	FakeEl.prototype.getAttribute = getAttr;
	const frameElGet = () => 'fe';

	globalThis.PerformanceEntry = FakePerfEntry;
	globalThis.Window = FakeWindow;
	globalThis.HTMLIFrameElement = FakeIFrame;
	globalThis.Document = FakeDoc;
	globalThis.Element = FakeEl;
	Reflect.defineProperty(globalThis, 'frameElement', {
		configurable: true,
		get: frameElGet,
	});

	try {
		const mod = await bundleLongEntryNatives();
		// Mutate prototypes after load to verify snapshots were captured.
		FakeDoc.prototype.querySelectorAll = () => [];
		FakeEl.prototype.getAttribute = () => null;

		assert.equal(
			mod.nativeEntryName.get.call(new FakePerfEntry()),
			'entry-name',
		);
		assert.equal(mod.nativeFrameElement, frameElGet);
		assert.equal(mod.nativeContentWindow.call(new FakeIFrame()), 'cw');
		assert.equal(mod.nativeQuery, qsa);
		assert.equal(mod.nativeContentType.call(new FakeDoc()), 'text/html');
		assert.equal(mod.nativeGetAttribute, getAttr);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete globalThis[k];
			else globalThis[k] = v;
		}
		if (savedFrameEl)
			Reflect.defineProperty(globalThis, 'frameElement', savedFrameEl);
		else delete globalThis.frameElement;
	}
});
