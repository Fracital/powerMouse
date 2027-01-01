import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint, plugins = []) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { pictureWindows } = await loadModule('src/inject/dom/pictureWindows.ts');
const { activationState, mayOpenPopup, popupOpened, LIFESPAN } =
	await loadModule('src/inject/dom/activation.ts', [
		{
			name: 'stub-proxy',
			setup(build) {
				build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
					path: 'proxy',
					namespace: 'stub',
				}));
				build.onLoad({ filter: /^proxy$/, namespace: 'stub' }, () => ({
					contents: 'export default class ProxyModule {}',
					loader: 'js',
				}));
			},
		},
	]);

describe('src/inject/dom/pictureWindows', () => {
	test('hooks requestWindow and window getters, injecting each time and applying once', async () => {
		const injected = [];
		let applies = 0;
		const pipWin = {
			__c: {
				applied: false,
				apply() {
					this.applied = true;
					applies++;
				},
			},
		};

		class DocumentPictureInPicture {
			async requestWindow() {
				return pipWin;
			}
			get window() {
				return pipWin;
			}
		}
		class DocumentPictureInPictureEvent {
			get window() {
				return pipWin;
			}
		}

		const realm = { DocumentPictureInPicture, DocumentPictureInPictureEvent };
		const wrap = (fn, handler) =>
			function (...args) {
				return handler(fn, this, args);
			};

		pictureWindows(realm, wrap, (ctx) => injected.push(ctx), '__c');

		const pip = new DocumentPictureInPicture();
		const evt = new DocumentPictureInPictureEvent();
		assert.equal(await pip.requestWindow(), pipWin);
		assert.equal(pip.window, pipWin);
		assert.equal(evt.window, pipWin);
		assert.equal(injected.length, 3);
		assert.equal(applies, 1);

		assert.doesNotThrow(() => pictureWindows({}, wrap, () => {}, '__c'));
	});
});

describe('src/inject/dom/activation', () => {
	test('masks foreign-only activations and consumes transient activation on popupOpened', () => {
		const win = {};
		const client = {
			global: {
				navigator: { userActivation: { isActive: true, hasBeenActive: true } },
			},
			proxiedTop: win,
			names: { client: '__c' },
			activation: null,
			popupConsumed: -Infinity,
		};
		win.__c = client;

		assert.equal(activationState(client), 15);
		assert.equal(mayOpenPopup(client), true);

		const now = Date.now();
		client.activation = {
			own: 0,
			foreign: now,
			input: 0,
			ownSticky: false,
			foreignSticky: true,
			walked: 0,
			hooked: true,
		};
		assert.equal(activationState(client), 12);
		assert.equal(mayOpenPopup(client), false);

		client.activation.own = now;
		client.activation.ownSticky = true;
		assert.equal(activationState(client), 15);
		assert.equal(mayOpenPopup(client), true);

		popupOpened(client);
		assert.equal(activationState(client), 14);
		assert.equal(mayOpenPopup(client), false);

		client.activation.own = now - LIFESPAN - 10;
		client.activation.foreign = now;
		assert.equal(activationState(client), 14);
	});
});
