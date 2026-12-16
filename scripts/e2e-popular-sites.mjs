#!/usr/bin/env node
/**
 * Headless end-to-end site compatibility runner driven by dist/stomp-driver.mjs
 * (stomp-webview --driver, zero Playwright, zero screen popups).
 *
 * Launches a local demo/server.js on a free loopback port and tests each site
 * in both Worker/Shadow mode (`stomp-demo:worker-mode = '1'`) and Iframe mode
 * (`stomp-demo:worker-mode = '0'`).
 *
 * Usage:
 *   node scripts/e2e-popular-sites.mjs
 *   node scripts/e2e-popular-sites.mjs --sites=fg,krunk --modes=shadow,iframe
 *   node scripts/e2e-popular-sites.mjs --timeout=45000 --verbose
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { launchStompBrowser } from '../dist/stomp-driver.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const SITES = [
	{
		id: 'fg',
		name: 'Flying Gorilla',
		url: 'https://pages.eli.gift/fg/',
		waitMs: 12000,
		check: {
			kind: 'fg',
		},
	},
	{
		id: 'krunk',
		name: 'krunk.io',
		url: 'https://krunk.io/',
		waitMs: 14000,
		check: {
			kind: 'krunk',
		},
	},
	{
		id: 'google',
		name: 'Google',
		url: 'https://www.google.com/',
		waitMs: 6000,
		check: {
			kind: 'google',
		},
	},
	{
		id: 'ddg',
		name: 'DuckDuckGo',
		url: 'https://duckduckgo.com/',
		waitMs: 7000,
		check: {
			kind: 'ddg',
		},
	},
	{
		id: 'bing',
		name: 'Bing',
		url: 'https://www.bing.com/',
		waitMs: 7000,
		check: {
			kind: 'bing',
		},
	},
	{
		id: 'wikipedia',
		name: 'Wikipedia (WASM)',
		url: 'https://en.wikipedia.org/wiki/WebAssembly',
		waitMs: 7000,
		check: {
			kind: 'wikipedia',
		},
	},
	{
		id: 'github',
		name: 'GitHub (powerMouse)',
		url: 'https://github.com/Fracital/powerMouse',
		waitMs: 8000,
		check: {
			kind: 'github',
		},
	},
	{
		id: 'roblox',
		name: 'Roblox Login',
		url: 'https://www.roblox.com/login',
		waitMs: 9000,
		check: {
			kind: 'roblox',
		},
	},
	{
		id: 'discord',
		name: 'Discord Login',
		url: 'https://discord.com/login',
		waitMs: 10000,
		check: {
			kind: 'discord',
		},
	},
	{
		id: 'reddit',
		name: 'Reddit',
		url: 'https://www.reddit.com/',
		waitMs: 8000,
		check: {
			kind: 'reddit',
		},
	},
	{
		id: 'youtube',
		name: 'YouTube',
		url: 'https://www.youtube.com/',
		waitMs: 10000,
		check: {
			kind: 'youtube',
		},
	},
	{
		id: 'stomp',
		name: 'stomp.fracit.al',
		url: 'https://stomp.fracit.al/',
		waitMs: 8000,
		check: {
			kind: 'stomp',
		},
	},
];

function parseArgs(argv) {
	const opts = {
		sites: null,
		modes: ['shadow', 'iframe'],
		timeout: 35000,
		verbose: false,
	};
	for (const arg of argv) {
		if (arg.startsWith('--sites=')) {
			opts.sites = arg
				.slice('--sites='.length)
				.split(',')
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean);
		} else if (arg.startsWith('--modes=')) {
			opts.modes = arg
				.slice('--modes='.length)
				.split(',')
				.map((s) => s.trim().toLowerCase())
				.filter((m) => m === 'shadow' || m === 'iframe');
		} else if (arg.startsWith('--timeout=')) {
			const n = Number(arg.slice('--timeout='.length));
			if (Number.isFinite(n) && n > 0) opts.timeout = n;
		} else if (arg === '--verbose' || arg === '-v') {
			opts.verbose = true;
		}
	}
	return opts;
}

function getFreePort() {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close((err) => (err ? reject(err) : resolve(port)));
		});
	});
}

async function waitForHttp(url, timeoutMs = 30000) {
	const deadline = Date.now() + timeoutMs;
	let lastErr = '';
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url);
			if (res.ok) return;
			lastErr = `HTTP ${res.status}`;
		} catch (err) {
			lastErr = String(err?.message || err);
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error(`Server at ${url} not ready: ${lastErr}`);
}

function startDemoServer(port) {
	const child = spawn(process.execPath, ['demo/server.js'], {
		cwd: ROOT,
		env: {
			...process.env,
			PORT: String(port),
			STOMP_PROXY_ORIGIN: '',
			STOMP_TOR_CLIENT: '0',
			STOMP_TOR_BOOTSTRAP: '0',
			STOMP_SITE_POOL: '0',
			STOMP_WISP_WEBTRANSPORT: '0',
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	const logs = [];
	const pushLog = (chunk) => {
		const s = chunk.toString('utf8');
		if (logs.length < 200) logs.push(s);
	};
	child.stdout.on('data', pushLog);
	child.stderr.on('data', pushLog);
	return { child, logs };
}

async function stopDemoServer(child) {
	if (!child || child.exitCode !== null) return;
	child.kill('SIGTERM');
	await new Promise((resolve) => {
		const timer = setTimeout(() => {
			try {
				child.kill('SIGKILL');
			} catch {
				// ignore
			}
			resolve();
		}, 4000);
		child.once('exit', () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function isChallengeOrIpBlock(probe) {
	const text = (probe.textSample || '').toLowerCase();
	const url = (probe.currentUrl || '').toLowerCase();
	if (
		url.includes('/sorry/') ||
		text.includes('unusual traffic from your computer network')
	) {
		return 'Datacenter IP /sorry';
	}
	if (
		text.includes('just a moment...') ||
		text.includes('verify you are human') ||
		text.includes('checking your browser before accessing') ||
		text.includes('attention required! | cloudflare') ||
		text.includes('whoa there, pardner!') ||
		text.includes('blocked by network security')
	) {
		return 'Cloudflare/IP Challenge';
	}
	return null;
}

/**
 * Inspects the active proxied tab in either Shadow/Worker mode or Iframe mode
 * directly from the host page.
 */
async function probeActiveTab(page, mode, kind) {
	return page.evaluate(
		({ mode, kind }) => {
			const frames = document.getElementById('frames');
			const activeEl = frames
				? frames.querySelector('.frame:not(.hidden)')
				: null;
			const omniInput = document.querySelector('#omnibox .url, .omnibox.url');
			const currentUrl = omniInput ? omniInput.value : '';

			if (!activeEl) {
				return {
					ok: false,
					reason: 'no active frame element',
					currentUrl,
				};
			}

			let root = null;
			let doc = null;
			let win;
			const modeDetected = mode;

			if (mode === 'shadow') {
				const sr =
					activeEl.shadowRoot || window.__e2eShadowRoots?.get(activeEl) || null;
				if (!sr) {
					return {
						ok: false,
						reason: 'active frame has no shadowRoot',
						tagName: activeEl.tagName,
						currentUrl,
					};
				}
				root = sr;
				doc = sr;
				win = window;
			} else {
				if (activeEl.tagName !== 'IFRAME') {
					return {
						ok: false,
						reason: `expected IFRAME, got ${activeEl.tagName}`,
						currentUrl,
					};
				}
				try {
					doc = activeEl.contentDocument;
					win = activeEl.contentWindow;
					root = doc;
				} catch (err) {
					return {
						ok: false,
						reason: `iframe cross-origin: ${err.message}`,
						currentUrl,
					};
				}
				if (!doc || !doc.documentElement) {
					return {
						ok: false,
						reason: 'iframe document empty',
						currentUrl,
					};
				}
			}

			const getText = () => {
				if (mode === 'shadow') {
					const body =
						root.querySelector('.stomp-body') ||
						root.querySelector('.stomp-root') ||
						root;
					return (body.innerText || body.textContent || '')
						.replace(/\s+/g, ' ')
						.trim();
				}
				return (doc.body?.innerText || doc.body?.textContent || '')
					.replace(/\s+/g, ' ')
					.trim();
			};

			const text = getText();
			const elements = root.querySelectorAll('*').length;
			const canvases = Array.from(root.querySelectorAll('canvas')).map((c) => {
				const rect = c.getBoundingClientRect();
				let glType = null;
				if (mode === 'iframe') {
					try {
						if (c.getContext) {
							// Do not create a new context if one might conflict; inspect attributes/dims
							glType = c.dataset?.stompGl || (c.width > 0 ? 'canvas' : null);
						}
					} catch {
						// ignore
					}
				} else {
					glType = c.dataset?.stompCanvasId
						? 'vdom-canvas'
						: c.width > 0
							? 'canvas'
							: null;
				}
				return {
					id: c.id || '',
					width: c.width,
					height: c.height,
					rectW: Math.round(rect.width),
					rectH: Math.round(rect.height),
					glType,
				};
			});

			let horizOverflow = false;
			let scrollWidth = 0;
			let clientWidth = 0;
			if (mode === 'shadow') {
				const scroller =
					root.querySelector('.stomp-html') ||
					root.querySelector('.stomp-root');
				if (scroller) {
					scrollWidth = scroller.scrollWidth;
					clientWidth = scroller.clientWidth;
					horizOverflow = scrollWidth > clientWidth + 4;
				}
			} else {
				scrollWidth = doc.documentElement.scrollWidth;
				clientWidth = win.innerWidth || doc.documentElement.clientWidth;
				horizOverflow = scrollWidth > clientWidth + 4;
			}

			const extra = {};

			if (kind === 'fg') {
				const unityCanvas =
					root.querySelector('#unity-canvas') || root.querySelector('canvas');
				const loadingBar = root.querySelector('#unity-loading-bar');
				const progressBar = root.querySelector('#unity-progress-bar-full');
				const warningBanner = root.querySelector('#unity-warning');
				const scripts = root.querySelectorAll('script').length;
				extra.hasUnityCanvas = !!unityCanvas;
				extra.unityCanvasDims = unityCanvas
					? `${unityCanvas.width}x${unityCanvas.height}`
					: 'none';
				extra.loadingVisible = loadingBar
					? getComputedStyle(loadingBar).display !== 'none'
					: false;
				extra.progressWidth = progressBar
					? progressBar.style.width || '0%'
					: '';
				extra.warningText = (warningBanner?.textContent || '').trim();
				extra.scripts = scripts;
				extra.hasUnityLoader =
					mode === 'iframe'
						? typeof win.createUnityInstance === 'function'
						: !!progressBar;
				if (mode === 'iframe') {
					const swCtrl = win.navigator?.serviceWorker?.controller;
					extra.swState = swCtrl
						? `${swCtrl.state}:${swCtrl.scriptURL}`
						: 'null';
					extra.scriptSrcs = Array.from(root.querySelectorAll('script[src]'))
						.map((s) => s.getAttribute('src'))
						.join(',');
				}
				extra.hasAudioCtx =
					mode === 'iframe'
						? typeof win.AudioContext === 'function' ||
							typeof win.webkitAudioContext === 'function'
						: true;
				extra.hasWebAssembly =
					mode === 'iframe' ? typeof win.WebAssembly === 'object' : true;
			} else if (kind === 'krunk') {
				const canvas =
					root.querySelector('#canvas') || root.querySelector('canvas');
				extra.hasCanvas = !!canvas;
				extra.canvasId = canvas?.id || '';
				extra.canvasDims = canvas
					? `${canvas.width}x${canvas.height} (${Math.round(canvas.getBoundingClientRect().width)}x${Math.round(canvas.getBoundingClientRect().height)})`
					: 'none';
				extra.hasClickToPlay = /click to play/i.test(text);
				extra.horizOverflow = horizOverflow;
			} else if (kind === 'google') {
				const input = root.querySelector(
					'textarea[name="q"], input[name="q"], input[title="Search"]',
				);
				extra.hasSearchBox = !!input;
				if (input) {
					input.focus();
					input.value = 'WebAssembly';
					input.dispatchEvent(new Event('input', { bubbles: true }));
					extra.typedValue = input.value;
				}
			} else if (kind === 'ddg') {
				const input = root.querySelector(
					'input[name="q"], textarea[name="q"], #searchbox_input, #search_form_input_homepage, [role="combobox"], [role="searchbox"], input[type="search"], input[placeholder*="Search" i], textarea[placeholder*="Search" i]',
				);
				extra.hasSearchBox = !!input;
				if (input) {
					input.focus();
					if ('value' in input) {
						input.value = 'stomp proxy';
						input.dispatchEvent(new Event('input', { bubbles: true }));
						extra.typedValue = input.value;
					} else {
						input.textContent = 'stomp proxy';
						extra.typedValue = input.textContent;
					}
				} else {
					extra.foundInputs = Array.from(
						root.querySelectorAll('input, textarea'),
					)
						.slice(0, 8)
						.map(
							(el) =>
								`${el.tagName.toLowerCase()}[type=${el.type || ''},name=${el.name || ''},id=${el.id || ''}]`,
						)
						.join(';');
				}
			} else if (kind === 'bing') {
				const input = root.querySelector(
					'#sb_form_q, textarea[name="q"], input[name="q"]',
				);
				extra.hasSearchBox = !!input;
				const bgEl = root.querySelector('.img_cont, #bgDiv, .hp_cont, body');
				extra.hasBg = !!bgEl;
			} else if (kind === 'wikipedia') {
				const heading = root.querySelector('#firstHeading, h1');
				const links = root.querySelectorAll(
					'#mw-content-text a[href], a[href]',
				);
				extra.heading = (heading?.textContent || '').trim();
				extra.linkCount = links.length;
			} else if (kind === 'github') {
				const hasRepo =
					/powermouse/i.test(text) || /fracital/i.test(text) || elements > 80;
				const commitLinks = root.querySelectorAll(
					'a[href*="/commit/"], a[href*="/commits"]',
				);
				extra.hasRepo = hasRepo;
				extra.commitLinks = commitLinks.length;
			} else if (kind === 'roblox') {
				const user = root.querySelector(
					'#login-username, input[name="username"], input[autocomplete="username"]',
				);
				const pass = root.querySelector(
					'#login-password, input[name="password"], input[type="password"]',
				);
				const btn = root.querySelector(
					'#login-button, button[type="submit"], button',
				);
				extra.hasUser = !!user;
				extra.hasPass = !!pass;
				extra.hasSubmit = !!btn;
				const bodyEl =
					mode === 'shadow'
						? root.querySelector('.stomp-body') ||
							root.querySelector('.dark-theme')
						: doc.body;
				const headerEl =
					root.querySelector('.rbx-header .text-header, h1, h2') || bodyEl;
				extra.textColor = headerEl ? getComputedStyle(headerEl).color : '';
				extra.bgColor = bodyEl ? getComputedStyle(bodyEl).backgroundColor : '';
			} else if (kind === 'discord') {
				const email = root.querySelector('input[name="email"]');
				const pass = root.querySelector('input[name="password"]');
				const submit = root.querySelector('button[type="submit"]');
				extra.hasEmail = !!email;
				extra.hasPass = !!pass;
				extra.hasSubmit = !!submit;
			} else if (kind === 'reddit') {
				const links = root.querySelectorAll('a[href]').length;
				extra.links = links;
				extra.hasContent = text.length > 80 || elements > 60;
			} else if (kind === 'youtube') {
				const ytd = root.querySelector(
					'ytd-app, ytm-app, #content, #masthead, input[name="search_query"]',
				);
				extra.hasShell = !!ytd;
				extra.ytdTag = ytd?.tagName || '';
			} else if (kind === 'stomp') {
				const commits = root.querySelectorAll(
					'#commits li, .commit, [class*="commit"]',
				);
				extra.hasPowerMouse = /powermouse|stomp/i.test(text);
				extra.commitsFound = commits.length;
				extra.hasUptime = /uptime|ready|online|ms|ago|commit/i.test(text);
			}

			return {
				ok: true,
				mode: modeDetected,
				currentUrl,
				elements,
				textLength: text.length,
				textSample: text.slice(0, 260),
				canvases,
				horizOverflow,
				scrollWidth,
				clientWidth,
				extra,
			};
		},
		{ mode, kind },
	);
}

function evaluateSiteResult(site, mode, probe, telemetry) {
	const challenge = isChallengeOrIpBlock(probe);
	const fontDecodeErrors = telemetry.consoleErrors.filter((m) =>
		/Failed to decode downloaded/i.test(m),
	).length;
	const shadyDomCrash = telemetry.consoleErrors
		.concat(telemetry.pageErrors)
		.some((m) => /ShadyDOM|shady/i.test(m) && /error|typeerror|crash/i.test(m));

	const fatalErrors = telemetry.pageErrors.length;
	const consoleErrCount = telemetry.consoleErrors.length;
	const netErrCount = telemetry.networkErrors.length;

	if (!probe.ok) {
		return {
			status: 'FAIL',
			detail: probe.reason || 'probe failed',
			canvasStatus: 'none',
			fontDecodeErrors,
			fatalErrors,
			consoleErrCount,
			netErrCount,
		};
	}

	const canvasStatus =
		probe.canvases && probe.canvases.length > 0
			? probe.canvases
					.map((c) => `${c.id || 'canvas'}:${c.width}x${c.height}`)
					.slice(0, 2)
					.join(', ')
			: 'none';

	if (challenge) {
		return {
			status: 'CHALLENGE',
			detail: `${challenge} (${probe.elements} els)`,
			canvasStatus,
			fontDecodeErrors,
			fatalErrors,
			consoleErrCount,
			netErrCount,
		};
	}

	const e = probe.extra || {};
	let pass;
	let detail;

	switch (site.check.kind) {
		case 'fg':
			pass =
				e.hasUnityCanvas &&
				probe.elements > 5 &&
				!e.warningText &&
				(mode === 'iframe'
					? e.hasUnityLoader
					: e.hasUnityLoader || e.progressWidth !== '');
			detail = `canvas=${e.unityCanvasDims}, loader=${e.hasUnityLoader}, prog=${e.progressWidth || 'n/a'}, wasm=${e.hasWebAssembly}, audio=${e.hasAudioCtx}${e.swState ? `, sw=${e.swState}` : ''}${e.warningText ? `, warn="${e.warningText.slice(0, 60)}"` : ''}`;
			break;
		case 'krunk':
			pass =
				e.hasCanvas &&
				!e.horizOverflow &&
				fatalErrors === 0 &&
				e.hasClickToPlay;
			detail = `canvas=${e.canvasDims}, clickToPlay=${e.hasClickToPlay}, hOverflow=${e.horizOverflow}`;
			break;
		case 'google':
			pass = e.hasSearchBox && e.typedValue === 'WebAssembly';
			detail = `searchBox=${e.hasSearchBox}, typed=${e.typedValue || 'none'}`;
			break;
		case 'ddg':
			pass = e.hasSearchBox && e.typedValue === 'stomp proxy';
			detail = `searchBox=${e.hasSearchBox}, typed=${e.typedValue || 'none'}${e.foundInputs ? `, inputs=[${e.foundInputs}]` : ''}`;
			break;
		case 'bing':
			pass = e.hasSearchBox && probe.elements > 20;
			detail = `searchBox=${e.hasSearchBox}, bg=${e.hasBg}, els=${probe.elements}`;
			break;
		case 'wikipedia':
			pass =
				/WebAssembly/i.test(e.heading || probe.textSample) && e.linkCount > 20;
			detail = `h1="${e.heading || ''}", links=${e.linkCount}`;
			break;
		case 'github':
			pass = e.hasRepo && probe.elements > 40;
			detail = `repo=${e.hasRepo}, commitLinks=${e.commitLinks}, els=${probe.elements}`;
			break;
		case 'roblox': {
			// Check light text color on dark theme (if rgb(r,g,b), average > 120 or text mounted)
			let lightText = true;
			const m = (e.textColor || '').match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
			if (m) {
				const avg = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
				lightText = avg >= 120;
			}
			pass =
				e.hasUser &&
				e.hasPass &&
				e.hasSubmit &&
				fontDecodeErrors === 0 &&
				lightText;
			detail = `form=${e.hasUser && e.hasPass && e.hasSubmit}, fontErr=${fontDecodeErrors}, color=${e.textColor || '?'}`;
			break;
		}
		case 'discord':
			pass = e.hasEmail && e.hasPass && e.hasSubmit;
			detail = `email=${e.hasEmail}, pass=${e.hasPass}, submit=${e.hasSubmit}`;
			break;
		case 'reddit':
			pass = e.hasContent && probe.elements > 30;
			detail = `els=${probe.elements}, links=${e.links}, textLen=${probe.textLength}`;
			break;
		case 'youtube':
			pass = (e.hasShell || probe.elements > 40) && !shadyDomCrash;
			detail = `shell=${e.ytdTag || e.hasShell}, shadyCrash=${shadyDomCrash}, els=${probe.elements}`;
			break;
		case 'stomp':
			pass = e.hasPowerMouse && probe.elements > 20;
			detail = `home=${e.hasPowerMouse}, commits=${e.commitsFound}, uptime=${e.hasUptime}`;
			break;
		default:
			pass = probe.elements > 10 && probe.textLength > 20;
			detail = `els=${probe.elements}, textLen=${probe.textLength}`;
	}

	return {
		status: pass ? 'PASS' : 'FAIL',
		detail,
		canvasStatus,
		fontDecodeErrors,
		fatalErrors,
		consoleErrCount,
		netErrCount,
	};
}

async function runSingleSite(browser, baseUrl, site, mode, opts) {
	const startedAt = Date.now();
	const page = await browser.newPage({
		viewport: { width: 1280, height: 800 },
		timeout: opts.timeout,
	});

	const telemetry = {
		consoleErrors: [],
		consoleWarnings: [],
		networkErrors: [],
		pageErrors: [],
	};

	page.on('console', (msg) => {
		const type = msg.type();
		const text = msg.text();
		if (type === 'error') {
			telemetry.consoleErrors.push(text);
			if (
				/Failed to load resource|ERR_|status of 4\d\d|status of 5\d\d/i.test(
					text,
				)
			) {
				telemetry.networkErrors.push(text);
			}
		} else if (type === 'warning') {
			telemetry.consoleWarnings.push(text);
		}
	});
	page.on('pageerror', (err) => {
		telemetry.pageErrors.push(err?.message || String(err));
	});

	try {
		// Seed localStorage on a lightweight same-origin endpoint so the demo page
		// boots once cleanly in the requested mode without aborting an in-flight init.
		await page.goto(`${baseUrl}api/status`, { timeout: opts.timeout });
		await page.evaluate(
			(val) => {
				localStorage.setItem('stomp-demo:worker-mode', val);
			},
			mode === 'shadow' ? '1' : '0',
		);
		await page.goto(baseUrl, { timeout: opts.timeout });

		const logStatus = await page.waitForFunction(
			() => {
				const el = document.getElementById('logMsg');
				const txt = (el?.textContent || '').trim();
				return /^(Ready|Error)/.test(txt) ? txt : null;
			},
			null,
			{ timeout: opts.timeout },
		);

		if (String(logStatus).startsWith('Error')) {
			throw new Error(`Demo init failed (${mode}): ${logStatus}`);
		}

		// Capture closed shadow roots created by ViewportHost so the headless E2E
		// harness can inspect rendered DOM, styles, canvases, and text in Shadow mode.
		await page.evaluate(() => {
			if (window.__e2eShadowRoots) return;
			const map = new WeakMap();
			window.__e2eShadowRoots = map;
			const orig = Element.prototype.attachShadow;
			Element.prototype.attachShadow = function (init) {
				const sr = orig.call(this, init);
				map.set(this, sr);
				return sr;
			};
		});

		const navStart = Date.now();
		await page.evaluate((targetUrl) => {
			const form = document.getElementById('mainForm');
			if (!form) throw new Error('mainForm not found');
			const input = form.querySelector('input[name="url"]');
			input.value = targetUrl;
			form.dispatchEvent(
				new Event('submit', { bubbles: true, cancelable: true }),
			);
		}, site.url);

		// Wait for active frame to appear
		await page.waitForFunction(
			(m) => {
				const frames = document.getElementById('frames');
				const el = frames ? frames.querySelector('.frame:not(.hidden)') : null;
				if (!el) return false;
				if (m === 'shadow') {
					return Boolean(el.shadowRoot || window.__e2eShadowRoots?.get(el));
				}
				return el.tagName === 'IFRAME';
			},
			mode,
			{ timeout: 20000 },
		);

		// Poll until site-specific readiness or waitMs expires
		const waitDeadline = Date.now() + site.waitMs;
		let probe = null;
		let verdict = null;
		while (Date.now() < waitDeadline) {
			await sleep(1200);
			probe = await probeActiveTab(page, mode, site.check.kind);
			verdict = evaluateSiteResult(site, mode, probe, telemetry);
			if (opts.verbose) {
				console.log(
					`     [poll ${((Date.now() - navStart) / 1000).toFixed(1)}s] ${verdict.status} ${verdict.detail}`,
				);
			}
			if (verdict.status === 'PASS' || verdict.status === 'CHALLENGE') {
				// For krunk.io give one extra beat to settle errors after CLICK TO PLAY
				if (site.id === 'krunk') {
					await sleep(1500);
					probe = await probeActiveTab(page, mode, site.check.kind);
					verdict = evaluateSiteResult(site, mode, probe, telemetry);
				}
				break;
			}
		}

		if (!probe) {
			probe = await probeActiveTab(page, mode, site.check.kind);
			verdict = evaluateSiteResult(site, mode, probe, telemetry);
		}

		const loadMs = Date.now() - navStart;
		return {
			site: site.name,
			id: site.id,
			mode,
			loadMs,
			totalMs: Date.now() - startedAt,
			status: verdict.status,
			detail: verdict.detail,
			canvas: verdict.canvasStatus,
			elements: probe.elements ?? 0,
			textLen: probe.textLength ?? 0,
			consoleErrors: verdict.consoleErrCount,
			networkErrors: verdict.netErrCount,
			pageErrors: verdict.fatalErrors,
			sampleConsoleErrors: telemetry.consoleErrors.slice(0, 5),
			samplePageErrors: telemetry.pageErrors.slice(0, 5),
			textSample: probe.textSample || '',
		};
	} catch (err) {
		return {
			site: site.name,
			id: site.id,
			mode,
			loadMs: Date.now() - startedAt,
			totalMs: Date.now() - startedAt,
			status: 'ERROR',
			detail: String(err?.message || err).slice(0, 140),
			canvas: 'none',
			elements: 0,
			textLen: 0,
			consoleErrors: telemetry.consoleErrors.length,
			networkErrors: telemetry.networkErrors.length,
			pageErrors: telemetry.pageErrors.length,
			sampleConsoleErrors: telemetry.consoleErrors.slice(0, 5),
			samplePageErrors: telemetry.pageErrors.slice(0, 5),
			textSample: '',
		};
	} finally {
		await page.close().catch(() => {});
	}
}

function formatMarkdownTable(results) {
	const lines = [
		'| Site | Mode | Status | Load | Elements / Text | Canvas / WebGL | Console / Net / Fatal Errs | Details |',
		'| --- | --- | --- | --- | --- | --- | --- | --- |',
	];
	for (const r of results) {
		const safeDetail = String(r.detail || '').replace(/\|/g, '\\|');
		const safeCanvas = String(r.canvas || 'none').replace(/\|/g, '\\|');
		lines.push(
			`| ${r.site} | ${r.mode} | **${r.status}** | ${(r.loadMs / 1000).toFixed(1)}s | ${r.elements} els / ${r.textLen} ch | ${safeCanvas} | ${r.consoleErrors} / ${r.networkErrors} / ${r.pageErrors} | ${safeDetail} |`,
		);
	}
	return lines.join('\n');
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const selectedSites = opts.sites
		? SITES.filter((s) => opts.sites.includes(s.id))
		: SITES;

	if (selectedSites.length === 0) {
		console.error('No matching sites selected.');
		process.exit(2);
	}

	const port = await getFreePort();
	const baseUrl = `http://127.0.0.1:${port}/`;
	console.log(`Starting local demo server on ${baseUrl}...`);
	const { child: server, logs: serverLogs } = startDemoServer(port);

	let browser = null;
	const results = [];

	try {
		await waitForHttp(`${baseUrl}api/status`, 30000);
		console.log(
			`Demo server ready on port ${port}. Launching headless stomp-webview...`,
		);
		browser = await launchStompBrowser({
			headless: true,
			width: 1280,
			height: 800,
			timeout: opts.timeout,
		});

		for (const site of selectedSites) {
			for (const mode of opts.modes) {
				console.log(`Testing [${mode}] ${site.name} (${site.url})...`);
				const res = await runSingleSite(browser, baseUrl, site, mode, opts);
				results.push(res);
				console.log(
					`  -> ${res.status} (${(res.loadMs / 1000).toFixed(1)}s) ${res.detail} [errs: c=${res.consoleErrors} n=${res.networkErrors} p=${res.pageErrors}]`,
				);
				if (opts.verbose && res.status !== 'PASS' && res.textSample) {
					console.log(`     [textSample] ${res.textSample.slice(0, 220)}`);
				}
				if (
					opts.verbose &&
					(res.sampleConsoleErrors.length || res.samplePageErrors.length)
				) {
					for (const e of res.sampleConsoleErrors) {
						console.log(`     [console.error] ${e.slice(0, 220)}`);
					}
					for (const e of res.samplePageErrors) {
						console.log(`     [pageerror] ${e.slice(0, 220)}`);
					}
				}
			}
		}

		console.log('\n## Live E2E Compatibility Matrix\n');
		console.log(formatMarkdownTable(results));

		const failed = results.filter(
			(r) => r.status === 'FAIL' || r.status === 'ERROR',
		);
		console.log(
			`\nSummary: ${results.filter((r) => r.status === 'PASS').length} PASS, ${results.filter((r) => r.status === 'CHALLENGE').length} CHALLENGE, ${failed.length} FAIL/ERROR (total ${results.length})`,
		);
		if (failed.length > 0) {
			process.exitCode = 1;
		}
	} catch (err) {
		console.error('Fatal runner error:', err);
		if (serverLogs.length) {
			console.error('Demo server logs:\n' + serverLogs.slice(-20).join(''));
		}
		process.exitCode = 1;
	} finally {
		if (browser) await browser.close().catch(() => {});
		await stopDemoServer(server);
	}
}

await main();
