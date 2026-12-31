import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { pictureWindows } from './src/inject/dom/pictureWindows.ts';
				export {
					RULE_METHOD_INTERFACES,
					RULE_STYLE_INTERFACES,
					ELEMENT_STYLE_INTERFACES,
				} from './src/inject/dom/cssRules.ts';
				export { blobLoads, opaqueCopies } from './src/inject/dom/blobLoads.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'own-collections-stub',
				setup(build) {
					build.onResolve({ filter: /ownCollections$/ }, () => ({
						path: 'ownCollections',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						loader: 'js',
						contents: `
							export class LazyMap extends Map {}
							export class LazySet extends Set {}
						`,
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('pictureWindows wraps requestWindow and window getters to inject and apply once', async () => {
	const { pictureWindows } = await loadModules();

	const injected = [];
	let applied = 0;
	const pipWin = {
		__stomp: {
			applied: false,
			apply() {
				this.applied = true;
				applied++;
			},
		},
	};
	const throwingWin = {};

	class FakeDocumentPictureInPicture {
		async requestWindow() {
			return pipWin;
		}
		get window() {
			return pipWin;
		}
	}
	class FakeDocumentPictureInPictureEvent {
		get window() {
			return throwingWin;
		}
	}

	const realm = {
		DocumentPictureInPicture: FakeDocumentPictureInPicture,
		DocumentPictureInPictureEvent: FakeDocumentPictureInPictureEvent,
	};
	const wrap = (target, handler) =>
		function (...args) {
			return handler(target, this, args);
		};

	pictureWindows(
		realm,
		wrap,
		(ctx) => {
			if (ctx === throwingWin) throw new Error('cross-origin');
			injected.push(ctx);
		},
		'__stomp',
	);

	const pip = new FakeDocumentPictureInPicture();
	assert.equal(await pip.requestWindow(), pipWin);
	assert.equal(pip.window, pipWin);
	assert.deepEqual(injected, [pipWin, pipWin]);
	assert.equal(applied, 1);

	// Throwing inject does not break the getter return value
	const ev = new FakeDocumentPictureInPictureEvent();
	assert.equal(ev.window, throwingWin);

	// Missing API is a no-op
	pictureWindows({}, wrap, () => {}, '__stomp');
});

test('cssRules interface lists and blobLoads/opaqueCopies collections', async () => {
	const {
		RULE_METHOD_INTERFACES,
		RULE_STYLE_INTERFACES,
		ELEMENT_STYLE_INTERFACES,
		blobLoads,
		opaqueCopies,
	} = await loadModules();

	assert.ok(RULE_METHOD_INTERFACES.includes('CSSStyleRule'));
	assert.ok(RULE_STYLE_INTERFACES.includes('CSSFontFaceRule'));
	assert.ok(RULE_STYLE_INTERFACES.includes('CSSNestedDeclarations'));
	assert.deepEqual(ELEMENT_STYLE_INTERFACES, [
		'HTMLElement',
		'MathMLElement',
		'SVGElement',
	]);

	blobLoads.set('blob:proxy/1', 'https://a.example/img.png');
	assert.equal(blobLoads.get('blob:proxy/1'), 'https://a.example/img.png');
	opaqueCopies.add('blob:proxy/2');
	assert.equal(opaqueCopies.has('blob:proxy/2'), true);
});
