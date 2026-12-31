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

test('rareReads returns frozen viewportSegments and Chrome-worded opaqueRefusal errors', async () => {
	const mod = await bundleAndImport('src/inject/dom/rareReads.ts');

	class FakeDOMRect {
		constructor(x, y, width, height) {
			this.x = x;
			this.y = y;
			this.width = width;
			this.height = height;
		}
	}
	const g = {
		Object,
		Array,
		DOMRect: FakeDOMRect,
		DOMException,
		innerWidth: 1280,
		innerHeight: 720,
	};

	const segs = mod.viewportSegments(g);
	assert.equal(Object.isFrozen(segs), true);
	assert.equal(segs.length, 1);
	assert.equal(segs[0].x, 0);
	assert.equal(segs[0].y, 0);
	assert.equal(segs[0].width, 1280);
	assert.equal(segs[0].height, 720);

	assert.match(
		mod.opaqueRefusal(g, 'localStorage').message,
		/read the 'localStorage' property from 'Window'/,
	);
	assert.match(
		mod.opaqueRefusal(g, 'cookie', true).message,
		/set the 'cookie' property on 'Document'/,
	);
	assert.match(
		mod.opaqueRefusal(g, 'databases').message,
		/execute 'databases' on 'IDBFactory'/,
	);
	assert.equal(mod.opaqueRefusal(g, 'open').name, 'SecurityError');
	assert.match(
		mod.opaqueRefusal(g, 'open').message,
		/execute 'open' on 'IDBFactory'/,
	);
});

test('pictureWindows injects and applies client on requestWindow and window getters', async () => {
	const { pictureWindows } = await bundleAndImport(
		'src/inject/dom/pictureWindows.ts',
	);
	const wrap = (fn, handler) =>
		function (...args) {
			return handler(fn, this, args);
		};

	// Safe no-op when DocumentPictureInPicture is missing.
	assert.doesNotThrow(() => pictureWindows({}, wrap, () => {}, '$c'));

	const injected = [];
	let appliedCount = 0;
	const makeWin = (alreadyApplied) => ({
		$c: {
			applied: alreadyApplied,
			apply() {
				this.applied = true;
				appliedCount += 1;
			},
		},
	});
	const win1 = makeWin(false);
	const win2 = makeWin(true);

	class DocumentPictureInPicture {
		async requestWindow() {
			return win1;
		}
		get window() {
			return win2;
		}
	}
	class DocumentPictureInPictureEvent {
		get window() {
			return win1;
		}
	}

	pictureWindows(
		{ DocumentPictureInPicture, DocumentPictureInPictureEvent },
		wrap,
		(ctx) => injected.push(ctx),
		'$c',
	);

	const pip = new DocumentPictureInPicture();
	assert.equal(await pip.requestWindow(), win1);
	assert.equal(appliedCount, 1);
	assert.equal(pip.window, win2);
	assert.equal(appliedCount, 1);

	const ev = new DocumentPictureInPictureEvent();
	assert.equal(ev.window, win1);
	assert.deepEqual(injected, [win1, win2, win1]);
});

test('cssRules exports expected interface lists', async () => {
	const mod = await bundleAndImport('src/inject/dom/cssRules.ts');
	assert.ok(mod.RULE_METHOD_INTERFACES.includes('CSSGroupingRule'));
	assert.ok(mod.RULE_STYLE_INTERFACES.includes('CSSNestedDeclarations'));
	assert.ok(mod.ELEMENT_STYLE_INTERFACES.includes('MathMLElement'));
});
