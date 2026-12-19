import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

let tmpDir;
let vdomMod;

before(async () => {
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'w31-reddit-posts-'));
	const outFile = path.join(tmpDir, 'vdom.mjs');
	await esbuild.build({
		entryPoints: [path.join(REPO_ROOT, 'src/vdom/index.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile,
		logLevel: 'silent',
	});
	vdomMod = await import(pathToFileURL(outFile).href);
});

after(async () => {
	if (tmpDir) {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

function createRedditBridge(extraOptions = {}) {
	const { VirtualDocument, installWorkerDomGlobals, ScopedStyleEngine } =
		vdomMod;
	const doc = new VirtualDocument({ url: 'https://www.reddit.com/' });
	const htmlEl = doc.createElement('html');
	const headEl = doc.createElement('head');
	const bodyEl = doc.createElement('body');
	htmlEl.appendChild(headEl);
	htmlEl.appendChild(bodyEl);
	doc.appendChild(htmlEl);
	const mutations = [];
	doc.setMutationSink((mut) => {
		mutations.push(mut);
	});
	const target = {};
	const styleEngine = new ScopedStyleEngine('w31-reddit');
	const handle = installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.reddit.com/',
		styleEngine,
		...extraOptions,
	});
	return { doc, target, handle, mutations };
}

describe('Wave 31 Reddit posts (shreddit-post / faceplate-partial / Lit) fixes', () => {
	test('importNode and cloneNode defer custom element upgrades until attributes and clonable DSD shadow roots are copied', () => {
		const { target, handle } = createRedditBridge();
		try {
			const seenInCtor = [];
			const seenAttrCallbacks = [];

			class ShredditPost extends target.HTMLElement {
				static observedAttributes = new Set(['id', 'author']);
				constructor() {
					super();
					seenInCtor.push({
						id: this.getAttribute('id'),
						author: this.getAttribute('author'),
						hasShadowRoot: Boolean(this.shadowRoot),
						slotCount: this.shadowRoot
							? this.shadowRoot.querySelectorAll('slot').length
							: 0,
					});
					if (!this.shadowRoot) {
						this.attachShadow({ mode: 'open' });
					}
				}
				attributeChangedCallback(name, _oldVal, newVal) {
					seenAttrCallbacks.push(`${name}=${newVal}`);
				}
			}

			target.customElements.define('shreddit-post', ShredditPost);

			// Parse into a <template> with clonable declarative shadow DOM
			const tpl = target.document.createElement('template');
			tpl.setHTMLUnsafe(
				'<article><shreddit-post id="t3_abc" author="alice">' +
					'<template shadowrootmode="open" shadowrootclonable>' +
					'<div class="card"><slot name="title"></slot><slot></slot></div>' +
					'</template>' +
					'<a slot="title" href="/r/test/comments/abc/">Hello Reddit</a>' +
					'</shreddit-post></article>',
			);

			// document.importNode(tpl.content, true) must NOT throw NotSupportedError
			// and must upgrade <shreddit-post> with attributes + cloned DSD already attached.
			const imported = target.document.importNode(tpl.content, true);
			const post = imported.querySelector('shreddit-post');
			assert.ok(
				post instanceof ShredditPost,
				'imported post should be upgraded',
			);
			assert.equal(seenInCtor.length, 1);
			assert.deepEqual(seenInCtor[0], {
				id: 't3_abc',
				author: 'alice',
				hasShadowRoot: true,
				slotCount: 2,
			});
			assert.ok(seenAttrCallbacks.includes('id=t3_abc'));
			assert.ok(seenAttrCallbacks.includes('author=alice'));

			// Element.prototype.cloneNode(true) must also preserve DSD and defer upgrade
			const cloned = post.cloneNode(true);
			assert.ok(
				cloned instanceof ShredditPost,
				'cloned post should be upgraded',
			);
			assert.equal(seenInCtor.length, 2);
			assert.deepEqual(seenInCtor[1], {
				id: 't3_abc',
				author: 'alice',
				hasShadowRoot: true,
				slotCount: 2,
			});
		} finally {
			handle.dispose();
		}
	});

	test('connectedCallback runs in top-down tree order so child Lit context-request events reach parent shreddit-post', () => {
		const { doc, target, handle } = createRedditBridge();
		try {
			const order = [];
			let childReceivedContext = null;

			class ShredditPost extends target.HTMLElement {
				connectedCallback() {
					order.push('shreddit-post');
					this.addEventListener('context-request', (ev) => {
						ev.stopPropagation();
						ev.detail.callback({ postId: this.getAttribute('id') });
					});
				}
			}

			class FaceplateTracker extends target.HTMLElement {
				connectedCallback() {
					order.push('faceplate-tracker');
					this.dispatchEvent(
						new target.CustomEvent('context-request', {
							bubbles: true,
							composed: true,
							detail: {
								callback(ctx) {
									childReceivedContext = ctx;
								},
							},
						}),
					);
				}
			}

			target.customElements.define('shreddit-post', ShredditPost);
			target.customElements.define('faceplate-tracker', FaceplateTracker);

			const parsed = target.Document.parseHTMLUnsafe(
				'<article><shreddit-post id="t3_999">' +
					'<template shadowrootmode="open"><slot></slot></template>' +
					'<faceplate-tracker noun="post"></faceplate-tracker>' +
					'</shreddit-post></article>',
			);

			const feed = target.document.createElement('shreddit-feed');
			doc.body.appendChild(feed);
			const partial = target.document.createElement('faceplate-partial');
			feed.appendChild(partial);

			partial.replaceWith(...parsed.body.childNodes);

			assert.deepEqual(order, ['shreddit-post', 'faceplate-tracker']);
			assert.deepEqual(childReceivedContext, { postId: 't3_999' });
		} finally {
			handle.dispose();
		}
	});

	test('inserting template.content into live document adopts moved children without mutating template.content ownerDocument', () => {
		const { doc, target, handle, mutations } = createRedditBridge();
		try {
			const tpl = target.document.createElement('template');
			const inertOwnerBefore = tpl.content.ownerDocument;
			assert.notEqual(inertOwnerBefore, doc);

			tpl.setHTMLUnsafe(
				'<article><shreddit-post id="t3_1"></shreddit-post></article>',
			);
			const feed = target.document.createElement('shreddit-feed');
			doc.body.appendChild(feed);
			const partial = target.document.createElement('faceplate-partial');
			feed.appendChild(partial);

			partial.replaceWith(tpl.content);

			assert.equal(
				tpl.content.ownerDocument,
				inertOwnerBefore,
				'template.content must retain its inert ownerDocument after insertion',
			);
			const insertedPost = feed.querySelector('shreddit-post');
			assert.ok(insertedPost);
			assert.equal(insertedPost.ownerDocument, target.document);
			assert.equal(insertedPost.isConnected, true);

			// Reusing the same template must NOT emit live-document mutations
			mutations.length = 0;
			tpl.setHTMLUnsafe('<div class="inert-again"></div>');
			assert.equal(
				mutations.filter((m) => m.kind === 'createElement').length,
				0,
				'reused template must stay inert and emit no live mutations',
			);
		} finally {
			handle.dispose();
		}
	});

	test('programmatic new CustomElement() registers with VirtualDocument and emits createElement before append', () => {
		const { doc, target, handle, mutations } = createRedditBridge();
		try {
			class ShredditPost extends target.HTMLElement {}
			target.customElements.define('shreddit-post', ShredditPost);

			mutations.length = 0;
			const post = new ShredditPost();
			post.setAttribute('id', 't3_ctor');
			doc.body.appendChild(post);

			const createIdx = mutations.findIndex(
				(m) =>
					m.kind === 'createElement' &&
					m.nodeId === post.nodeId &&
					m.tagName === 'shreddit-post',
			);
			const appendIdx = mutations.findIndex(
				(m) =>
					m.kind === 'append' &&
					m.parentId === doc.body.nodeId &&
					m.childId === post.nodeId,
			);
			assert.ok(
				createIdx >= 0,
				'createElement mutation must be emitted for new CustomElement()',
			);
			assert.ok(appendIdx > createIdx, 'append must come after createElement');
			assert.equal(doc.getNodeById(post.nodeId), post);
		} finally {
			handle.dispose();
		}
	});

	test('IntersectionObserver reports edge-inclusive intersection for zero-height measured faceplate-partial sentinels', async () => {
		const { LayoutGeometryCache } = vdomMod;
		const cache = new LayoutGeometryCache();
		const { doc, target, handle } = createRedditBridge({
			viewportWidth: 1280,
			viewportHeight: 800,
			onObserveLayout: () => {},
		});
		doc.setGeometryReader((id) => cache.readGeometry(id));
		try {
			const feed = target.document.createElement('shreddit-feed');
			const partial = target.document.createElement('faceplate-partial');
			partial.setAttribute('loading', 'lazy');
			partial.setAttribute('src', '/svc/shreddit/feeds/popular-feed');
			feed.appendChild(partial);
			doc.body.appendChild(feed);

			// Zero-height horizontal strip spanning across left edge (-20..620, y=300, h=0)
			cache.writeGeometry(partial.nodeId, {
				x: -20,
				y: 300,
				width: 640,
				height: 0,
				scrollWidth: 640,
				scrollHeight: 0,
				clientWidth: 640,
				clientHeight: 0,
				scrollTop: 0,
				scrollLeft: 0,
			});

			const seen = [];
			const io = new target.IntersectionObserver(
				(entries) => {
					for (const e of entries) {
						seen.push({
							isIntersecting: e.isIntersecting,
							ratio: e.intersectionRatio,
						});
					}
				},
				{ rootMargin: '0px', threshold: 0 },
			);
			io.observe(partial);
			await new Promise((r) => setTimeout(r, 20));

			assert.equal(seen.length, 1);
			assert.equal(seen[0].isIntersecting, true);
			assert.equal(seen[0].ratio, 1);
			io.disconnect();
		} finally {
			handle.dispose();
		}
	});

	test('Document.parseHTMLUnsafe keeps <style>/<link> after body content inside parsed.body', () => {
		const { target, handle } = createRedditBridge();
		try {
			const parsed = target.Document.parseHTMLUnsafe(
				'<article><shreddit-post id="t3_s1"></shreddit-post></article>' +
					'<style>.post-inline { color: red; }</style>' +
					'<link rel="stylesheet" href="/post.css">',
			);
			assert.equal(parsed.head.children.length, 0);
			assert.equal(parsed.body.children.length, 3);
			assert.equal(parsed.body.children[0].localName, 'article');
			assert.equal(parsed.body.children[1].localName, 'style');
			assert.equal(parsed.body.children[2].localName, 'link');
		} finally {
			handle.dispose();
		}
	});
});
