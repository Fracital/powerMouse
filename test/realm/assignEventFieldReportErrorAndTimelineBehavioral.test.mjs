import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualDocumentTimeline,
				VirtualEvent,
			} from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, VirtualDocumentTimeline, VirtualEvent } = mod;

describe('src/vdom/VirtualDOM.ts assignEventField, reportListenerError, and timeline behavioral', () => {
	test('assignEventField handles configurable, non-configurable, and prototype-setter target descriptors', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		doc.appendChild(el);

		let seen = 0;
		el.addEventListener('ev', () => {
			seen++;
		});

		// Configurable getter-only own property is replaced with a writable data property.
		const cfgEv = new VirtualEvent('ev', { bubbles: false });
		Object.defineProperty(cfgEv, 'target', {
			get: () => 'fake',
			configurable: true,
			enumerable: true,
		});
		el.dispatchEvent(cfgEv);
		assert.equal(cfgEv.target, el);
		assert.equal(cfgEv._target, el);

		// Non-configurable getter-only own property does not abort dispatch and still updates _target.
		const frozenEv = new VirtualEvent('ev', { bubbles: false });
		Object.defineProperty(frozenEv, 'target', {
			get: () => 'locked',
			configurable: false,
			enumerable: true,
		});
		el.dispatchEvent(frozenEv);
		assert.equal(frozenEv.target, 'locked');
		assert.equal(frozenEv._target, el);

		// Prototype setter is invoked when present.
		const setterCalls = [];
		class ProtoSetterEvent extends VirtualEvent {
			get target() {
				return this._customTarget ?? null;
			}
			set target(v) {
				setterCalls.push(v);
				this._customTarget = v;
			}
		}
		const protoEv = new ProtoSetterEvent('ev', { bubbles: false });
		delete protoEv.target;
		setterCalls.length = 0;
		el.dispatchEvent(protoEv);
		assert.equal(setterCalls.includes(el), true);
		assert.equal(protoEv.target, el);
		assert.equal(seen, 3);
	});

	test('reportListenerError routes non-error events to reportError and falls back to console.error', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		const origReportError = globalThis.reportError;
		const origConsoleError = console.error;
		const reported = [];
		const logged = [];
		try {
			globalThis.reportError = (err) => {
				reported.push(err);
			};
			console.error = (err) => {
				logged.push(err);
			};

			const e1 = new Error('boom-click');
			const e2 = new Error('boom-error');
			const e3 = new Error('boom-fallback');

			el.addEventListener('click', () => {
				throw e1;
			});
			el.dispatchEvent(new VirtualEvent('click'));
			assert.deepEqual(reported, [e1]);
			assert.deepEqual(logged, []);

			// 'error' events bypass reportError to avoid recursion.
			el.addEventListener('error', () => {
				throw e2;
			});
			el.dispatchEvent(new VirtualEvent('error'));
			assert.deepEqual(reported, [e1]);
			assert.deepEqual(logged, [e2]);

			// If reportError throws, fall back to console.error.
			globalThis.reportError = () => {
				throw new Error('reportError failed');
			};
			el.addEventListener('custom', () => {
				throw e3;
			});
			el.dispatchEvent(new VirtualEvent('custom'));
			assert.deepEqual(logged, [e2, e3]);
		} finally {
			globalThis.reportError = origReportError;
			console.error = origConsoleError;
		}

		// VirtualDocumentTimeline clamps non-finite originTime to 0 and keeps currentTime >= 0.
		const nanTl = new VirtualDocumentTimeline({ originTime: NaN });
		const infTl = new VirtualDocumentTimeline({ originTime: Infinity });
		assert.equal(nanTl.originTime, 0);
		assert.equal(infTl.originTime, 0);
		assert.equal(nanTl.currentTime >= 0, true);
		const futureTl = new VirtualDocumentTimeline({ originTime: 1e15 });
		assert.equal(futureTl.currentTime, 0);
	});
});
