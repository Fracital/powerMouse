// ControllerInit.obfuscateDom: opt-in per-session deterministic obfuscation
// of DOM identifiers (id, name, class, data-*) and CSS selectors in the real
// DOM, transparent to scripts inside the proxied document and nested frames
// (about:blank and srcdoc SafeFrames), while keeping STomp's built-in adblock
// cosmetic rules working.
import { done, FIXTURE, launch, ok, PROXY, sleep } from '../lib.mjs';

const TARGET = `${FIXTURE}pages/obfuscate-dom.html`;
const browser = await launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.stack || e.message));

await page.goto(`${PROXY}?noadblock`);
await page.waitForFunction(
	() => window.controller && window.controller.isReady,
	null,
	{ timeout: 45000 },
);

async function runCase(initExtra) {
	return page.evaluate(
		async ({ target, initExtra }) => {
			const ctrl = new window.StompController({
				serviceworker: window.controller.serviceworker,
				directory: window.controller.directory.pathname,
				codec: 'xor',
				cache: false,
				transport: window.controller.transport,
				...initExtra,
			});
			await ctrl.wait();
			const iframe = document.createElement('iframe');
			iframe.style.width = '800px';
			iframe.style.height = '600px';
			document.body.appendChild(iframe);
			const f = ctrl.createFrame(iframe);
			await f.go(target);

			let report = null;
			for (let i = 0; i < 120; i++) {
				await new Promise((r) => setTimeout(r, 100));
				try {
					const win = iframe.contentWindow;
					if (win?.__obf?.done) {
						report = win.__obf;
						break;
					}
				} catch {
					// navigating
				}
			}
			// Inspect the REAL DOM from the host realm (bypassing page hooks!)
			const doc = iframe.contentDocument;
			const getAttr = Element.prototype.getAttribute;
			const getNames = Element.prototype.getAttributeNames;
			const qsa = Document.prototype.querySelectorAll;
			const allEls = [...qsa.call(doc, '*')];
			const realSnapshot = allEls.map((el) => ({
				tag: el.tagName,
				id: getAttr.call(el, 'id'),
				name: getAttr.call(el, 'name'),
				cls: getAttr.call(el, 'class'),
				attrs: getNames.call(el),
			}));
			const cosmeticHits = {
				gptPrefix: qsa.call(doc, 'div[id^="div-gpt-"]').length,
				gptAd: qsa.call(doc, '[id^="div-gpt-ad"]').length,
				googleAdsName: qsa.call(doc, '[name^="google_ads_iframe"]').length,
				dataAdStatus: qsa.call(doc, '[data-ad-status]').length,
				adsbygoogle: qsa.call(doc, '.adsbygoogle').length,
				ytIcon: qsa.call(doc, 'yt-icon').length,
				jsname: qsa.call(doc, '[jsname]').length,
				ytAction: qsa.call(doc, '[yt-action]').length,
				rawOgSite: qsa.call(doc, 'meta[content="YouTube"]').length,
				rawLdJson: [
					...qsa.call(doc, 'script[type="application/ld+json"]'),
				].filter((s) =>
					String(
						Reflect.getOwnPropertyDescriptor(
							Node.prototype,
							'textContent',
						).get.call(s) || '',
					).includes('YouTube'),
				).length,
				rawSlot: qsa.call(doc, '[slot="yt-slot"]').length,
				rawPart: qsa.call(doc, '[part="yt-part"]').length,
			};

			// Check real DOM inside nested about:blank and srcdoc frames too
			const nestedReal = [];
			for (const childFrame of [...qsa.call(doc, 'iframe')]) {
				try {
					const cdoc = childFrame.contentDocument;
					if (!cdoc) continue;
					nestedReal.push({
						cosmeticAdsbygoogle: qsa.call(cdoc, '.adsbygoogle').length,
						cosmeticBlankId: qsa.call(cdoc, '#blank-ad').length,
						cosmeticSrcdocId: qsa.call(cdoc, '#srcdoc-ad').length,
						cosmeticData:
							qsa.call(cdoc, '[data-ad-blank]').length +
							qsa.call(cdoc, '[data-ad-safe]').length,
					});
				} catch {
					// ignore
				}
			}

			iframe.remove();
			ctrl.close?.();
			return {
				hasConfigKey: typeof ctrl.config.obfuscateDom === 'string',
				report,
				realSnapshot,
				cosmeticHits,
				nestedReal,
			};
		},
		{ target: TARGET, initExtra },
	);
}

// 1. Explicit opt-out (obfuscateDom: false): real DOM keeps original identifiers
const off = await runCase({ obfuscateDom: false, adblock: false });
ok('obfuscateDom: false disables config.obfuscateDom', !off.hasConfigKey);
ok(
	'obfuscateDom: false keeps original identifiers in real DOM',
	off.cosmeticHits.gptPrefix >= 1 &&
		off.cosmeticHits.googleAdsName >= 1 &&
		off.cosmeticHits.dataAdStatus === 1 &&
		off.cosmeticHits.adsbygoogle >= 2,
	JSON.stringify(off.cosmeticHits),
);

// 2. Default (on by default), adblock: false
const on = await runCase({ adblock: false });
ok('obfuscateDom: config carries per-session key', on.hasConfigKey);
ok(
	'obfuscateDom: cosmetic adblocker selectors match 0 elements in real DOM',
	on.cosmeticHits.gptPrefix === 0 &&
		on.cosmeticHits.gptAd === 0 &&
		on.cosmeticHits.googleAdsName === 0 &&
		on.cosmeticHits.dataAdStatus === 0 &&
		on.cosmeticHits.adsbygoogle === 0,
	JSON.stringify(on.cosmeticHits),
);
const realText = JSON.stringify(on.realSnapshot);
ok(
	'obfuscateDom: no raw ad identifiers appear anywhere in real DOM attributes',
	!realText.includes('div-gpt-ad') &&
		!realText.includes('google_ads_iframe') &&
		!realText.includes('adsbygoogle') &&
		!realText.includes('data-ad-'),
	realText.slice(0, 300),
);
ok(
	'obfuscateDom: nested about:blank and srcdoc frames have 0 cosmetic hits in real DOM',
	on.nestedReal.length >= 2 &&
		on.nestedReal.every(
			(n) =>
				n.cosmeticAdsbygoogle === 0 &&
				n.cosmeticBlankId === 0 &&
				n.cosmeticSrcdocId === 0 &&
				n.cosmeticData === 0,
		),
	JSON.stringify(on.nestedReal),
);

const r = on.report;
ok('obfuscateDom: page completed', r?.done === true, JSON.stringify(r));
ok(
	'obfuscateDom: virtualized id, className, classList, name, dataset, attributes match originals',
	r?.id === 'div-gpt-ad-12345' &&
		r?.attrId === 'div-gpt-ad-12345' &&
		r?.className === 'adsbygoogle ad-slot' &&
		r?.hasCls === true &&
		JSON.stringify(r?.clsList) === JSON.stringify(['adsbygoogle', 'ad-slot']) &&
		r?.dsStatus === 'filled' &&
		r?.dsClient === 'ca-pub-123' &&
		r?.dsIn === true &&
		JSON.stringify(r?.dsKeys) === JSON.stringify(['adClient', 'adStatus']) &&
		r?.hasData === true &&
		r?.getData === 'filled' &&
		r?.attrNodeName === 'data-ad-status' &&
		r?.attrNodeVal === 'filled' &&
		r?.attrIdVal === 'div-gpt-ad-12345' &&
		r?.frameName === 'google_ads_iframe_0',
	JSON.stringify(r),
);
ok(
	'obfuscateDom: top-level window named accessors return DOM element or iframe contentWindow and yield on write',
	r?.winById === true &&
		r?.winByDynId === true &&
		r?.winByAttrNodeId === true &&
		r?.winByFrameName === true &&
		r?.winByWrittenName === true &&
		r?.winOverrideOk === true &&
		r?.attrNodeElId === 'div-gpt-ad-attrnode' &&
		r?.writtenFrameId === 'google_ads_iframe_written' &&
		r?.writtenFrameName === 'google_ads_iframe_written',
	JSON.stringify({
		winById: r?.winById,
		winByDynId: r?.winByDynId,
		winByAttrNodeId: r?.winByAttrNodeId,
		winByFrameName: r?.winByFrameName,
		winByWrittenName: r?.winByWrittenName,
		winOverrideOk: r?.winOverrideOk,
		attrNodeElId: r?.attrNodeElId,
		writtenFrameId: r?.writtenFrameId,
		writtenFrameName: r?.writtenFrameName,
	}),
);
ok(
	'obfuscateDom: getElementById, getElementsByClassName, getElementsByName, querySelector/All, matches, closest work',
	r?.byId === true &&
		r?.byCls >= 2 &&
		r?.byName === 1 &&
		r?.qsExact === true &&
		r?.qsPrefix === true &&
		r?.qsaNamePrefix === 2 &&
		r?.matchesPrefix === true &&
		r?.closest === true,
	JSON.stringify(r),
);
ok(
	'obfuscateDom: innerHTML readback restores original identifiers',
	r?.innerHTMLReadback?.includes('id="inner-ad"') &&
		r?.innerHTMLReadback?.includes('class="adsbygoogle"') &&
		r?.innerHTMLReadback?.includes('data-ad-inner="ok"') &&
		r?.innerHTMLReadback?.includes('id="adj-ad"'),
	JSON.stringify(r?.innerHTMLReadback),
);
ok(
	'obfuscateDom: live classList/dataset/setAttribute mutations and CSSOM insertRule work',
	r?.dynId === 'dyn-ad' &&
		JSON.stringify(r?.dynClasses) ===
			JSON.stringify(['dyn-b', 'dyn-cls', 'toggled-cls']) &&
		r?.dynData === '1' &&
		r?.dynExtra === 'yes' &&
		r?.dynColor === 'rgb(77, 88, 99)',
	JSON.stringify([
		r?.dynId,
		r?.dynClasses,
		r?.dynData,
		r?.dynExtra,
		r?.dynColor,
	]),
);
ok(
	'obfuscateDom: external <link> stylesheet and inline <style> selectors match obfuscated DOM',
	r?.extColor === 'rgb(11, 22, 33)' &&
		r?.extBg === 'rgb(44, 55, 66)' &&
		r?.extBorder === '7px' &&
		r?.extPad === '13px' &&
		r?.frameWidth === '300px' &&
		r?.inlineColor === 'rgb(101, 102, 103)' &&
		r?.inlineMargin === '19px',
	JSON.stringify([
		r?.extColor,
		r?.extBg,
		r?.extBorder,
		r?.extPad,
		r?.frameWidth,
		r?.inlineColor,
		r?.inlineMargin,
	]),
);
ok(
	'obfuscateDom: CSS Nesting, IDREF (for/htmlFor/label.control/aria-labelledby), namedItem, and MutationObserver work',
	r?.nestColor === 'rgb(12, 34, 56)' &&
		r?.labelFor === 'ad-input' &&
		r?.labelForAttr === 'ad-input' &&
		r?.labelControlMatch === true &&
		r?.ariaLabelledBy === 'ad-label' &&
		r?.namedFormOk === true &&
		Array.isArray(r?.obsRecords) &&
		r.obsRecords.length >= 1 &&
		r.obsRecords[0]?.name === 'data-ad-obs' &&
		r.obsRecords[0]?.old === 'before',
	JSON.stringify({
		nestColor: r?.nestColor,
		labelFor: r?.labelFor,
		labelForAttr: r?.labelForAttr,
		labelControlMatch: r?.labelControlMatch,
		ariaLabelledBy: r?.ariaLabelledBy,
		namedFormOk: r?.namedFormOk,
		obsRecords: r?.obsRecords,
	}),
);
ok(
	'obfuscateDom: CSSRule.cssText and <style>.textContent deobfuscate selectors',
	r?.ruleCssText?.includes('#dyn-ad') &&
		r?.ruleCssText?.includes('.dyn-cls') &&
		r?.styleTextContent?.includes('#inline-ad'),
	JSON.stringify({
		ruleCssText: r?.ruleCssText,
		styleTextContent: r?.styleTextContent?.slice(0, 120),
	}),
);
ok(
	'obfuscateDom: about:blank and srcdoc SafeFrames read original identifiers and match CSS',
	r?.blank?.id === 'blank-ad' &&
		r?.blank?.cls === 'adsbygoogle' &&
		r?.blank?.ds === 'yes' &&
		r?.blank?.color === 'rgb(111, 112, 113)' &&
		r?.srcdoc?.id === 'srcdoc-ad' &&
		r?.srcdoc?.cls === 'adsbygoogle' &&
		r?.srcdoc?.ds === '1' &&
		r?.srcdoc?.color === 'rgb(201, 202, 203)',
	JSON.stringify([r?.blank, r?.srcdoc]),
);
ok(
	'obfuscateDom: custom elements (yt-icon) randomized in real DOM and transparent to scripts/CSS',
	on.cosmeticHits.ytIcon === 0 &&
		r?.customEl?.definedCtor === true &&
		r?.customEl?.getName === 'yt-icon' &&
		r?.customEl?.parsedInstance === true &&
		r?.customEl?.parsedUpgraded === true &&
		r?.customEl?.parsedTagName === 'YT-ICON' &&
		r?.customEl?.parsedLocalName === 'yt-icon' &&
		r?.customEl?.parsedNodeName === 'YT-ICON' &&
		r?.customEl?.parsedColor === 'rgb(33, 44, 55)' &&
		r?.customEl?.createdInstance === true &&
		r?.customEl?.constructedTagName === 'YT-ICON' &&
		r?.customEl?.byTagCount === 4 &&
		r?.customEl?.qsMatch === true &&
		r?.customEl?.innerReadback?.includes('<yt-icon'),
	JSON.stringify([on.cosmeticHits.ytIcon, r?.customEl]),
);
ok(
	'obfuscateDom: framework attrs, slot/part, head <meta>/ld+json, and MediaSession hardened',
	on.cosmeticHits.jsname === 0 &&
		on.cosmeticHits.ytAction === 0 &&
		on.cosmeticHits.rawOgSite === 0 &&
		on.cosmeticHits.rawLdJson === 0 &&
		on.cosmeticHits.rawSlot === 0 &&
		on.cosmeticHits.rawPart === 0 &&
		r?.hardened?.jsname === 'ytBtn' &&
		r?.hardened?.hasJsname === true &&
		r?.hardened?.ytAction === 'click' &&
		r?.hardened?.fwColor === 'rgb(66, 77, 88)' &&
		r?.hardened?.slotProp === 'yt-slot' &&
		r?.hardened?.slotElName === 'yt-slot' &&
		r?.hardened?.partAttr === 'yt-part' &&
		r?.hardened?.ogContentProp === 'YouTube' &&
		r?.hardened?.ogContentAttr === 'YouTube' &&
		r?.hardened?.ldText?.includes('YouTube') &&
		r?.hardened?.txtNodeVal === 'world' &&
		r?.hardened?.fragTextVal === 'frag' &&
		(r?.hardened?.msTitle === 'Secret Video' || r?.hardened?.msTitle === null),
	JSON.stringify([on.cosmeticHits, r?.hardened]),
);

// 3. obfuscateDom: true WITH built-in STomp adblock enabled
const withAdblock = await runCase({
	obfuscateDom: true,
	adblock: {
		lists: [
			{
				url: 'inline:obf-test',
				filters: '##.stomp-blocked-ad\n###stomp-blocked-id\n',
			},
		],
	},
});
ok(
	'obfuscateDom + built-in adblock: cosmetic rules still hide matching obfuscated elements',
	withAdblock.cosmeticHits.adsbygoogle === 0 &&
		withAdblock.report?.blockedDisplay === 'none',
	JSON.stringify([
		withAdblock.cosmeticHits,
		withAdblock.report?.blockedDisplay,
	]),
);

ok('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
await sleep(50);
await done(browser);
