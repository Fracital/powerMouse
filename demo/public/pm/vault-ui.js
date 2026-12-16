// STomp Account / Sign-In, Brave-inspired Password Manager, and In-Page
// Autofill + Save-Password Bar. Loaded as a classic script before pm/main.js
// (matching pm/extensions-page.js) and lazily imports dist/vault.mjs from the
// active runtime scope (/stomp/vault.mjs in dev/desktop, /runtime/vault.mjs in
// protected builds).

const VAULT_UI = {
	mod: null,
	modPromise: null,
	client: null,
	hooks: null,
	accountMode: 'signin', // 'signin' | 'register' | 'local'
	needs2fa: false,
	accountMsg: null, // { tone: 'error'|'ok'|'info', text: string }
	pmTab: 'passwords', // 'passwords' | 'passkeys' | 'notes' | 'generator' | 'settings'
	search: '',
	editor: null, // null | { kind: 'login'|'note', cipher: object|null }
	genMode: 'password', // 'password' | 'passphrase'
	genOpts: {
		length: 20,
		uppercase: true,
		lowercase: true,
		numbers: true,
		symbols: true,
		avoidAmbiguous: true,
		words: 4,
		separator: '-',
		capitalize: true,
		includeNumber: true,
	},
	genValue: '',
	totpTimer: 0,
	watchers: new WeakMap(),
	autofillTarget: null,
	autofillDoc: null,
	autofillHideTimer: 0,
	savePrompt: null,
	toastTimer: 0,
	toastEl: null,
};

const VAULT_ICONS = {
	account:
		'<circle cx="12" cy="8.5" r="3.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M5.5 19a6.5 6.5 0 0 1 13 0"/>',
	key: '<circle cx="8.5" cy="12" r="3.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M12 12h8m-3 0v3m3-3v2.5"/>',
	lock: '<rect x="5" y="11" width="14" height="9" rx="2" fill="none" stroke="currentColor" stroke-width="1.7"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M8 11V8a4 4 0 0 1 8 0v3"/>',
	copy: '<rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
	eye: '<path fill="none" stroke="currentColor" stroke-width="1.6" d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/>',
	refresh:
		'<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4"/>',
	edit: '<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M4 20h4L19 9l-4-4L4 16z"/>',
	trash:
		'<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
	fill: '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" d="M5 12h14m-5-5 5 5-5 5"/>',
};

function vaultSvg(name, size = 15) {
	return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${VAULT_ICONS[name] || ''}</svg>`;
}

function vaultEl(tag, className, text) {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function vaultConfig() {
	return window.STOMP_CONFIG || window.BROWSER_CONFIG || {};
}

function vaultDefaultServerUrl() {
	const cfg = vaultConfig();
	return cfg.vaultUrl || '/vault';
}

function vaultProfileName() {
	try {
		return globalThis.PMProfile?.name || 'default';
	} catch {
		return 'default';
	}
}

function isDesktopApp() {
	return Boolean(window.__stompNative);
}

function vaultToast(message) {
	if (VAULT_UI.toastTimer) clearTimeout(VAULT_UI.toastTimer);
	if (!VAULT_UI.toastEl) {
		VAULT_UI.toastEl = vaultEl('div', 'vaultToast');
		VAULT_UI.toastEl.setAttribute('role', 'status');
		document.body.append(VAULT_UI.toastEl);
	}
	VAULT_UI.toastEl.textContent = message;
	VAULT_UI.toastEl.hidden = false;
	VAULT_UI.toastTimer = setTimeout(() => {
		if (VAULT_UI.toastEl) VAULT_UI.toastEl.hidden = true;
	}, 2200);
}

async function copySecret(text, label = 'Copied') {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
		} else {
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.append(ta);
			ta.select();
			document.execCommand('copy');
			ta.remove();
		}
		vaultToast(label);
		VAULT_UI.client?.touchActivity?.();
	} catch {
		vaultToast('Copy failed');
	}
}

function formatSyncTime(ts) {
	if (!ts) return 'Not synced yet';
	const ms = typeof ts === 'string' ? Date.parse(ts) : Number(ts);
	if (!Number.isFinite(ms)) return 'Synced';
	const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (diff < 15) return 'Synced just now';
	if (diff < 60) return `Synced ${diff}s ago`;
	const mins = Math.floor(diff / 60);
	if (mins < 60) return `Synced ${mins}m ago`;
	const hrs = Math.floor(mins / 60);
	return `Synced ${hrs}h ago`;
}

function hostFromUrl(url) {
	try {
		return new URL(url).hostname;
	} catch {
		return (
			String(url || '')
				.replace(/^https?:\/\//i, '')
				.split('/')[0] || ''
		);
	}
}

function initialsOf(str, fallback = 'S') {
	const clean = String(str || '').trim();
	if (!clean) return fallback;
	return clean[0].toUpperCase();
}

async function ensureVaultModule() {
	if (VAULT_UI.mod) return VAULT_UI.mod;
	if (!VAULT_UI.modPromise) {
		const cfg = vaultConfig();
		const base = cfg.scope || '/stomp/';
		const normalized = base.endsWith('/') ? base : `${base}/`;
		VAULT_UI.modPromise = import(`${normalized}vault.mjs`)
			.then((mod) => {
				VAULT_UI.mod = mod;
				if (!VAULT_UI.client && mod.VaultClient) {
					VAULT_UI.client = new mod.VaultClient({
						serverUrl: vaultDefaultServerUrl(),
						namespace: mod.VAULT_NAMESPACE || 'stomp',
						profile: vaultProfileName(),
					});
					VAULT_UI.client.onChange(() => {
						syncVaultMenuBadges();
						if (isVaultPageOpen()) buildVaultPage();
					});
				}
				syncVaultMenuBadges();
				return mod;
			})
			.catch((err) => {
				VAULT_UI.modPromise = null;
				console.warn('[vault-ui] failed to load vault module:', err);
				return null;
			});
	}
	return VAULT_UI.modPromise;
}

function getVaultStatus() {
	if (VAULT_UI.client) return VAULT_UI.client.getStatus();
	return {
		state: 'signed_out',
		mode: 'remote',
		email: '',
		name: '',
		serverUrl: vaultDefaultServerUrl(),
		namespace: 'stomp',
		lastSyncedAt: null,
		cipherCount: 0,
		folderCount: 0,
		autoLockMinutes: 15,
	};
}

function isVaultPageOpen() {
	const page = document.getElementById('shieldsPage');
	return (
		page &&
		!page.classList.contains('hidden') &&
		page.dataset.view === 'passwords'
	);
}

/** Update toolbar account pill and menu item labels/badges */
function syncVaultMenuBadges() {
	const status = getVaultStatus();
	const pill = document.getElementById('toolAccount');
	const avatar = document.getElementById('toolAccountAvatar');
	if (pill && avatar) {
		pill.dataset.state = status.state;
		if (status.state === 'signed_out') {
			avatar.innerHTML = vaultSvg('account', 15);
			pill.title = 'STomp Account - Sign In';
		} else {
			avatar.textContent = initialsOf(status.email || status.name, 'V');
			pill.title =
				status.state === 'unlocked'
					? `STomp Account (${status.email || 'Local Vault'}, Unlocked)`
					: `STomp Account (${status.email || 'Local Vault'}, Locked)`;
		}
	}

	const menuAccount = document.getElementById('menuAccount');
	if (menuAccount) {
		const badge =
			status.state === 'unlocked'
				? `<span class="vaultMenuBadge" data-tone="good">${status.mode === 'local' ? 'Local' : 'Synced'}</span>`
				: status.state === 'locked'
					? '<span class="vaultMenuBadge" data-tone="warn">Locked</span>'
					: '<span class="vaultMenuBadge">Sign in</span>';
		const label =
			status.state === 'signed_out'
				? 'Account'
				: status.email
					? status.email.split('@')[0]
					: 'Account';
		const arrow = menuAccount.querySelector('.pmSubmenuArrow');
		menuAccount.innerHTML = `${VAULT_UI.hooks?.shieldIcon ? VAULT_UI.hooks.shieldIcon('account') : vaultSvg('account', 20)}<span>${vaultEscapeHtml(label)}</span>${badge}`;
		if (arrow) menuAccount.append(arrow);
	}

	const menuPasswords = document.getElementById('menuPasswords');
	if (menuPasswords) {
		const badge =
			status.state === 'unlocked' && status.cipherCount > 0
				? `<span class="vaultMenuBadge">${status.cipherCount}</span>`
				: status.state === 'locked'
					? '<span class="vaultMenuBadge" data-tone="warn">Locked</span>'
					: '';
		const arrow = menuPasswords.querySelector('.pmSubmenuArrow');
		menuPasswords.innerHTML = `${VAULT_UI.hooks?.shieldIcon ? VAULT_UI.hooks.shieldIcon('key') : vaultSvg('key', 20)}<span>Password Manager</span>${badge}`;
		if (arrow) menuPasswords.append(arrow);
	}
}

function vaultEscapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function makeMessageBanner(msg) {
	if (!msg) return null;
	const el = vaultEl('div', 'vaultMsg', msg.text);
	el.dataset.tone = msg.tone || 'info';
	return el;
}

function generateCurrentSecret() {
	const mod = VAULT_UI.mod;
	if (!mod?.VaultCrypto) return '';
	if (VAULT_UI.genMode === 'passphrase') {
		VAULT_UI.genValue = mod.VaultCrypto.generatePassphrase({
			words: VAULT_UI.genOpts.words,
			separator: VAULT_UI.genOpts.separator,
			capitalize: VAULT_UI.genOpts.capitalize,
			includeNumber: VAULT_UI.genOpts.includeNumber,
		});
	} else {
		VAULT_UI.genValue = mod.VaultCrypto.generatePassword({
			length: VAULT_UI.genOpts.length,
			uppercase: VAULT_UI.genOpts.uppercase,
			lowercase: VAULT_UI.genOpts.lowercase,
			numbers: VAULT_UI.genOpts.numbers,
			symbols: VAULT_UI.genOpts.symbols,
			avoidAmbiguous: VAULT_UI.genOpts.avoidAmbiguous,
		});
	}
	return VAULT_UI.genValue;
}

function startTotpTicker() {
	if (VAULT_UI.totpTimer) return;
	VAULT_UI.totpTimer = setInterval(() => {
		const pills = document.querySelectorAll('[data-totp-secret]');
		if (!pills.length) {
			clearInterval(VAULT_UI.totpTimer);
			VAULT_UI.totpTimer = 0;
			return;
		}
		updateTotpPills(pills);
	}, 1000);
}

async function updateTotpPills(pills) {
	const mod = VAULT_UI.mod;
	if (!mod?.VaultCrypto?.generateTotp) return;
	for (const pill of pills) {
		const secret = pill.dataset.totpSecret;
		if (!secret) continue;
		try {
			const res = await mod.VaultCrypto.generateTotp(secret);
			const formatted =
				res.code.length === 6
					? `${res.code.slice(0, 3)} ${res.code.slice(3)}`
					: res.code;
			pill.dataset.totpCode = res.code;
			const codeEl = pill.querySelector('.vaultTotpCode');
			if (codeEl) codeEl.textContent = formatted;
			const arc = pill.querySelector('.vaultTotpRingArc');
			if (arc) {
				const r = 5.2;
				const circ = 2 * Math.PI * r;
				const frac = Math.max(
					0,
					Math.min(1, res.remainingSeconds / res.period),
				);
				arc.setAttribute('stroke-dasharray', circ.toFixed(2));
				arc.setAttribute('stroke-dashoffset', (circ * (1 - frac)).toFixed(2));
			}
		} catch {
			const codeEl = pill.querySelector('.vaultTotpCode');
			if (codeEl) codeEl.textContent = 'Invalid TOTP';
		}
	}
}

function createTotpPill(secret) {
	const btn = vaultEl('button', 'vaultTotpPill');
	btn.type = 'button';
	btn.dataset.totpSecret = secret;
	btn.title = 'Click to copy 2FA code';
	btn.innerHTML = `<svg class="vaultTotpRing" viewBox="0 0 14 14" aria-hidden="true"><circle class="vaultTotpRingTrack" cx="7" cy="7" r="5.2"/><circle class="vaultTotpRingArc" cx="7" cy="7" r="5.2"/></svg><span class="vaultTotpCode">••• •••</span>`;
	btn.addEventListener('click', (e) => {
		e.stopPropagation();
		if (btn.dataset.totpCode)
			copySecret(btn.dataset.totpCode, '2FA code copied');
	});
	updateTotpPills([btn]);
	startTotpTicker();
	return btn;
}

// ============================================================================
// 1. Account / Sign-In Submenu (Hover-expanding in #pmMenu)
// ============================================================================

function buildAccountSubmenu() {
	const wrap = vaultEl('div', 'vaultSubPanel');
	wrap.dataset.vaultPanel = 'account';

	// Prevent clicks inside form inputs from propagating and closing popovers
	wrap.addEventListener('click', (e) => e.stopPropagation());

	const header = vaultEl('div', 'vaultSubHeader');
	const title = vaultEl('div', 'vaultSubTitle');
	title.textContent = 'STomp Account';
	const iso = vaultEl('span', 'vaultIsoPill', 'stomp');
	iso.title = 'Strict namespace isolation, separate from SystemYA accounts';
	title.append(iso);
	header.append(title);
	wrap.append(header);

	if (!VAULT_UI.mod) {
		wrap.append(
			vaultEl('p', 'vaultSubCaption', 'Loading encrypted vault engine…'),
		);
		ensureVaultModule().then(() => {
			if (wrap.isConnected) VAULT_UI.hooks?.refreshSubmenu?.();
		});
		return [wrap];
	}

	const client = VAULT_UI.client;
	const status = client.getStatus();
	const settings = client.getSettings();

	const banner = makeMessageBanner(VAULT_UI.accountMsg);
	if (banner) wrap.append(banner);

	if (status.state === 'signed_out') {
		wrap.append(
			vaultEl(
				'p',
				'vaultSubCaption',
				'Zero-knowledge encrypted sync isolated to STomp (separate from SystemYA).',
			),
		);

		const tabs = vaultEl('div', 'vaultTabs');
		tabs.setAttribute('role', 'tablist');
		for (const [id, label] of [
			['signin', 'Sign In'],
			['register', 'Create'],
			['local', 'Local Only'],
		]) {
			const b = vaultEl('button', 'vaultTabBtn', label);
			b.type = 'button';
			b.setAttribute('role', 'tab');
			b.setAttribute('aria-selected', String(VAULT_UI.accountMode === id));
			b.addEventListener('click', () => {
				VAULT_UI.accountMode = id;
				VAULT_UI.accountMsg = null;
				VAULT_UI.needs2fa = false;
				VAULT_UI.hooks?.refreshSubmenu?.();
			});
			tabs.append(b);
		}
		wrap.append(tabs);

		const form = document.createElement('form');
		form.autocomplete = 'off';

		let emailInput = null;
		let nameInput = null;
		let serverInput = null;
		let totpInput = null;

		if (VAULT_UI.accountMode !== 'local') {
			const emailField = vaultEl('div', 'vaultField');
			emailField.append(vaultEl('label', 'vaultFieldLabel', 'Email'));
			emailInput = vaultEl('input', 'vaultInput');
			emailInput.type = 'email';
			emailInput.required = true;
			emailInput.placeholder = 'you@example.com';
			emailField.append(emailInput);
			form.append(emailField);
		}

		if (VAULT_UI.accountMode === 'register') {
			const nameField = vaultEl('div', 'vaultField');
			nameField.append(
				vaultEl('label', 'vaultFieldLabel', 'Display Name (optional)'),
			);
			nameInput = vaultEl('input', 'vaultInput');
			nameInput.type = 'text';
			nameInput.placeholder = 'Your name';
			nameField.append(nameInput);
			form.append(nameField);
		}

		const pwField = vaultEl('div', 'vaultField');
		pwField.append(vaultEl('label', 'vaultFieldLabel', 'Master Password'));
		const pwRow = vaultEl('div', 'vaultInputRow');
		const pwInput = vaultEl('input', 'vaultInput');
		pwInput.type = 'password';
		pwInput.required = true;
		pwInput.placeholder =
			VAULT_UI.accountMode === 'signin'
				? 'Enter master password'
				: 'Choose a strong master password';
		const eyeBtn = vaultEl('button', 'vaultIconBtn');
		eyeBtn.type = 'button';
		eyeBtn.title = 'Show / hide password';
		eyeBtn.innerHTML = vaultSvg('eye', 15);
		eyeBtn.addEventListener('click', () => {
			pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
		});
		pwRow.append(pwInput, eyeBtn);
		pwField.append(pwRow);
		form.append(pwField);

		if (VAULT_UI.accountMode === 'signin') {
			const totpField = vaultEl('div', 'vaultField');
			totpField.append(
				vaultEl(
					'label',
					'vaultFieldLabel',
					VAULT_UI.needs2fa
						? '2FA Authenticator Code (required)'
						: '2FA Code (optional)',
				),
			);
			totpInput = vaultEl('input', 'vaultInput');
			totpInput.type = 'text';
			totpInput.inputMode = 'numeric';
			totpInput.placeholder = '6-digit TOTP code';
			totpField.append(totpInput);
			form.append(totpField);
		}

		if (VAULT_UI.accountMode !== 'local') {
			const srvField = vaultEl('div', 'vaultField');
			srvField.append(vaultEl('label', 'vaultFieldLabel', 'Vault Server URL'));
			serverInput = vaultEl('input', 'vaultInput');
			serverInput.type = 'text';
			serverInput.value = settings.serverUrl || vaultDefaultServerUrl();
			serverInput.placeholder = '/vault';
			srvField.append(serverInput);
			form.append(srvField);
		}

		const submitBtn = vaultEl(
			'button',
			'vaultBtn vaultBtnPrimary',
			VAULT_UI.accountMode === 'register'
				? 'Create STomp Account'
				: VAULT_UI.accountMode === 'local'
					? 'Create Local Encrypted Vault'
					: 'Sign In',
		);
		submitBtn.type = 'submit';
		submitBtn.style.width = '100%';
		form.append(submitBtn);

		form.addEventListener('submit', async (e) => {
			e.preventDefault();
			submitBtn.disabled = true;
			VAULT_UI.accountMsg = null;
			try {
				if (serverInput && serverInput.value.trim()) {
					client.updateSettings({ serverUrl: serverInput.value.trim() });
				}
				if (VAULT_UI.accountMode === 'local') {
					await client.setupLocalVault(pwInput.value, 'Local Vault');
					VAULT_UI.accountMsg = {
						tone: 'ok',
						text: 'Local encrypted vault ready.',
					};
				} else if (VAULT_UI.accountMode === 'register') {
					await client.register({
						email: emailInput.value.trim(),
						masterPassword: pwInput.value,
						name: nameInput?.value.trim() || undefined,
					});
					VAULT_UI.accountMsg = {
						tone: 'ok',
						text: 'Account created and synced!',
					};
				} else {
					await client.login({
						email: emailInput.value.trim(),
						masterPassword: pwInput.value,
						twoFactorToken: totpInput?.value.trim() || undefined,
					});
					VAULT_UI.needs2fa = false;
					VAULT_UI.accountMsg = {
						tone: 'ok',
						text: 'Signed in & vault unlocked.',
					};
				}
				syncVaultMenuBadges();
				VAULT_UI.hooks?.refreshSubmenu?.();
			} catch (err) {
				if (
					VAULT_UI.mod?.VaultTwoFactorRequiredError &&
					err instanceof VAULT_UI.mod.VaultTwoFactorRequiredError
				) {
					VAULT_UI.needs2fa = true;
					VAULT_UI.accountMsg = {
						tone: 'info',
						text: 'Two-factor code required. Enter your 6-digit TOTP code.',
					};
				} else {
					VAULT_UI.accountMsg = {
						tone: 'error',
						text: err?.message || 'Authentication failed.',
					};
				}
				submitBtn.disabled = false;
				VAULT_UI.hooks?.refreshSubmenu?.();
			}
		});

		wrap.append(form);
		return [wrap];
	}

	// Signed-in or Local Vault Account Card
	const card = vaultEl('div', 'vaultAccountCard');
	card.append(
		vaultEl(
			'div',
			'vaultAvatarLg',
			initialsOf(status.email || status.name, 'V'),
		),
	);
	const meta = vaultEl('div', 'vaultAccountMeta');
	meta.append(
		vaultEl(
			'div',
			'vaultAccountEmail',
			status.email ||
				(status.mode === 'local' ? 'Local Encrypted Vault' : 'STomp Account'),
		),
	);
	const statusLine = vaultEl('div', 'vaultAccountStatus');
	const stateText =
		status.state === 'unlocked'
			? status.mode === 'local'
				? 'Unlocked · Local'
				: `Unlocked · ${formatSyncTime(status.lastSyncedAt)}`
			: 'Vault Locked';
	statusLine.textContent = stateText;
	meta.append(statusLine);
	card.append(meta);
	wrap.append(card);

	if (status.state === 'locked') {
		const unlockForm = document.createElement('form');
		unlockForm.autocomplete = 'off';
		const pwField = vaultEl('div', 'vaultField');
		pwField.append(vaultEl('label', 'vaultFieldLabel', 'Master Password'));
		const pwInput = vaultEl('input', 'vaultInput');
		pwInput.type = 'password';
		pwInput.required = true;
		pwInput.placeholder = 'Enter master password to unlock';
		pwField.append(pwInput);
		unlockForm.append(pwField);

		const row = vaultEl('div', 'vaultBtnRow');
		const unlockBtn = vaultEl(
			'button',
			'vaultBtn vaultBtnPrimary',
			'Unlock Vault',
		);
		unlockBtn.type = 'submit';
		const signOutBtn = vaultEl('button', 'vaultBtn vaultBtnDanger', 'Sign Out');
		signOutBtn.type = 'button';
		signOutBtn.addEventListener('click', async () => {
			await client.logout();
			VAULT_UI.accountMsg = { tone: 'info', text: 'Signed out.' };
			syncVaultMenuBadges();
			VAULT_UI.hooks?.refreshSubmenu?.();
		});
		row.append(unlockBtn, signOutBtn);
		unlockForm.append(row);

		unlockForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			unlockBtn.disabled = true;
			VAULT_UI.accountMsg = null;
			try {
				await client.unlock(pwInput.value);
				VAULT_UI.accountMsg = { tone: 'ok', text: 'Vault unlocked.' };
				syncVaultMenuBadges();
				VAULT_UI.hooks?.refreshSubmenu?.();
			} catch (err) {
				VAULT_UI.accountMsg = {
					tone: 'error',
					text: err?.message || 'Incorrect master password.',
				};
				unlockBtn.disabled = false;
				VAULT_UI.hooks?.refreshSubmenu?.();
			}
		});
		wrap.append(unlockForm);
	} else {
		const actions = vaultEl('div', 'vaultBtnRow');
		actions.style.marginBottom = '10px';
		if (status.mode === 'remote') {
			const syncBtn = vaultEl('button', 'vaultBtn vaultBtnPrimary', 'Sync Now');
			syncBtn.type = 'button';
			syncBtn.addEventListener('click', async () => {
				syncBtn.disabled = true;
				syncBtn.textContent = 'Syncing…';
				try {
					await client.sync();
					VAULT_UI.accountMsg = { tone: 'ok', text: 'Synced just now.' };
				} catch (err) {
					VAULT_UI.accountMsg = {
						tone: 'error',
						text: err?.message || 'Sync failed.',
					};
				}
				syncVaultMenuBadges();
				VAULT_UI.hooks?.refreshSubmenu?.();
			});
			actions.append(syncBtn);
		}
		const lockBtn = vaultEl('button', 'vaultBtn', 'Lock Vault');
		lockBtn.type = 'button';
		lockBtn.addEventListener('click', () => {
			client.lock();
			VAULT_UI.accountMsg = { tone: 'info', text: 'Vault locked.' };
			hideVaultAutofill();
			syncVaultMenuBadges();
			VAULT_UI.hooks?.refreshSubmenu?.();
		});
		const signOutBtn = vaultEl('button', 'vaultBtn vaultBtnDanger', 'Sign Out');
		signOutBtn.type = 'button';
		signOutBtn.addEventListener('click', async () => {
			await client.logout();
			VAULT_UI.accountMsg = { tone: 'info', text: 'Signed out.' };
			hideVaultAutofill();
			syncVaultMenuBadges();
			VAULT_UI.hooks?.refreshSubmenu?.();
		});
		actions.append(lockBtn, signOutBtn);
		wrap.append(actions);
	}

	// Auto-lock timer
	const autoLockRow = vaultEl('label', 'vaultMetaRow');
	autoLockRow.append(vaultEl('span', '', 'Auto-lock timer'));
	const sel = vaultEl('select', 'vaultSelect');
	for (const [mins, label] of [
		[1, '1 min'],
		[5, '5 min'],
		[15, '15 min'],
		[30, '30 min'],
		[60, '1 hour'],
		[0, 'Never'],
	]) {
		const opt = document.createElement('option');
		opt.value = String(mins);
		opt.textContent = label;
		if (Number(settings.autoLockMinutes ?? 15) === mins) opt.selected = true;
		sel.append(opt);
	}
	sel.addEventListener('change', () => {
		client.setAutoLockMinutes(Number(sel.value));
		vaultToast(`Auto-lock: ${sel.options[sel.selectedIndex].textContent}`);
	});
	autoLockRow.append(sel);
	wrap.append(autoLockRow);

	// Desktop / Web persistence indicator
	const persistRow = vaultEl('div', 'vaultMetaRow');
	persistRow.append(vaultEl('span', '', 'Storage'));
	persistRow.append(
		vaultEl(
			'span',
			'vaultIsoPill',
			isDesktopApp() ? 'Desktop Profile' : 'Encrypted Browser Vault',
		),
	);
	wrap.append(persistRow);

	return [wrap];
}

// ============================================================================
// 2. Password Manager Submenu (Hover-expanding in #pmMenu)
// ============================================================================

function buildPasswordsSubmenu() {
	const wrap = vaultEl('div', 'vaultSubPanel');
	wrap.dataset.vaultPanel = 'passwords';
	wrap.addEventListener('click', (e) => e.stopPropagation());

	const header = vaultEl('div', 'vaultSubHeader');
	const title = vaultEl('div', 'vaultSubTitle', 'Password Manager');
	const openFullBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Open Full');
	openFullBtn.type = 'button';
	openFullBtn.addEventListener('click', () => {
		VAULT_UI.hooks?.openShieldsPage?.('passwords');
	});
	header.append(title, openFullBtn);
	wrap.append(header);

	if (!VAULT_UI.mod) {
		wrap.append(vaultEl('p', 'vaultSubCaption', 'Loading password manager…'));
		ensureVaultModule().then(() => {
			if (wrap.isConnected) VAULT_UI.hooks?.refreshSubmenu?.();
		});
		return [wrap];
	}

	const client = VAULT_UI.client;
	const status = client.getStatus();

	if (status.state !== 'unlocked') {
		wrap.append(
			vaultEl(
				'p',
				'vaultSubCaption',
				status.state === 'locked'
					? `Vault is locked (${status.email || 'Local Vault'}). Unlock to view or autofill passwords.`
					: 'Sign in to STomp Account or create a local encrypted vault to store passwords, passkeys, and notes.',
			),
		);
		if (status.state === 'locked') {
			const form = document.createElement('form');
			form.autocomplete = 'off';
			const pw = vaultEl('input', 'vaultInput');
			pw.type = 'password';
			pw.required = true;
			pw.placeholder = 'Master password';
			pw.style.marginBottom = '8px';
			const errEl = vaultEl('div', 'vaultMsg');
			errEl.hidden = true;
			const btn = vaultEl('button', 'vaultBtn vaultBtnPrimary', 'Unlock Vault');
			btn.type = 'submit';
			btn.style.width = '100%';
			form.append(pw, errEl, btn);
			form.addEventListener('submit', async (e) => {
				e.preventDefault();
				btn.disabled = true;
				errEl.hidden = true;
				try {
					await client.unlock(pw.value);
					syncVaultMenuBadges();
					VAULT_UI.hooks?.refreshSubmenu?.();
				} catch (err) {
					errEl.dataset.tone = 'error';
					errEl.textContent = err?.message || 'Incorrect master password.';
					errEl.hidden = false;
					btn.disabled = false;
				}
			});
			wrap.append(form);
		} else {
			const btn = vaultEl(
				'button',
				'vaultBtn vaultBtnPrimary',
				'Sign In / Set Up Vault',
			);
			btn.type = 'button';
			btn.style.width = '100%';
			btn.addEventListener('click', () => {
				const acct = document.getElementById('menuAccount');
				if (acct) VAULT_UI.hooks?.openSubmenu?.(acct);
			});
			wrap.append(btn);
		}
		return [wrap];
	}

	// Search bar
	const searchWrap = vaultEl('div', 'vaultSearchWrap');
	const searchInput = vaultEl('input', 'vaultInput');
	searchInput.type = 'search';
	searchInput.placeholder = 'Search logins, passkeys, notes…';
	searchInput.value = VAULT_UI.search;
	searchInput.addEventListener('input', () => {
		VAULT_UI.search = searchInput.value;
		renderSubmenuBody(bodyHost);
	});
	searchWrap.append(searchInput);
	wrap.append(searchWrap);

	// Tabs
	const tabs = vaultEl('div', 'vaultTabs');
	tabs.setAttribute('role', 'tablist');
	for (const [id, label] of [
		['passwords', 'Logins'],
		['passkeys', 'Passkeys'],
		['notes', 'Notes'],
		['generator', 'Gen'],
		['settings', 'Opts'],
	]) {
		const b = vaultEl('button', 'vaultTabBtn', label);
		b.type = 'button';
		b.setAttribute('role', 'tab');
		b.setAttribute('aria-selected', String(VAULT_UI.pmTab === id));
		b.addEventListener('click', () => {
			VAULT_UI.pmTab = id;
			for (const child of tabs.children) {
				child.setAttribute('aria-selected', String(child === b));
			}
			renderSubmenuBody(bodyHost);
		});
		tabs.append(b);
	}
	wrap.append(tabs);

	const bodyHost = vaultEl('div');
	renderSubmenuBody(bodyHost);
	wrap.append(bodyHost);

	return [wrap];
}

function renderSubmenuBody(host) {
	host.replaceChildren();
	const client = VAULT_UI.client;
	const mod = VAULT_UI.mod;
	if (!client || !mod) return;

	if (VAULT_UI.pmTab === 'passwords') {
		const activeUrl = VAULT_UI.hooks?.getActiveUrl?.() || '';
		const matched = activeUrl
			? mod.AutofillEngine.matchCredentialsForUrl(
					activeUrl,
					client.getCiphers(),
					client.getSettings().neverSaveHosts,
				)
			: [];
		const matchedIds = new Set(matched.map((c) => c.id));
		const logins = client.searchCiphers(VAULT_UI.search, 1);

		// Pin current-site matches first
		logins.sort(
			(a, b) => Number(matchedIds.has(b.id)) - Number(matchedIds.has(a.id)),
		);

		const list = vaultEl('div', 'vaultList');
		if (!logins.length) {
			list.append(
				vaultEl(
					'div',
					'vaultEmpty',
					VAULT_UI.search ? 'No matching logins.' : 'No saved logins yet.',
				),
			);
		} else {
			for (const c of logins.slice(0, 30)) {
				const row = vaultEl('div', 'vaultCipherRow');
				if (matchedIds.has(c.id)) row.dataset.match = 'true';
				const siteHost = hostFromUrl(c.login?.uris?.[0]?.uri || '');
				row.append(
					vaultEl(
						'div',
						'vaultCipherIcon',
						initialsOf(c.name || siteHost, 'L'),
					),
				);

				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', c.name || siteHost || 'Login'),
				);
				info.append(
					vaultEl(
						'div',
						'vaultCipherSub',
						c.login?.username || siteHost || 'No username',
					),
				);
				if (c.login?.totp) {
					const totpWrap = vaultEl('div');
					totpWrap.style.marginTop = '3px';
					totpWrap.append(createTotpPill(c.login.totp));
					info.append(totpWrap);
				}
				row.append(info);

				const acts = vaultEl('div', 'vaultCipherActions');
				if (matchedIds.has(c.id)) {
					const fillBtn = vaultEl('button', 'vaultIconBtn');
					fillBtn.type = 'button';
					fillBtn.title = 'Autofill into active tab';
					fillBtn.innerHTML = vaultSvg('fill', 14);
					fillBtn.addEventListener('click', () => {
						autofillIntoActiveTab(c);
						VAULT_UI.hooks?.closePopovers?.();
					});
					acts.append(fillBtn);
				}
				if (c.login?.password) {
					const cpBtn = vaultEl('button', 'vaultIconBtn');
					cpBtn.type = 'button';
					cpBtn.title = 'Copy password';
					cpBtn.innerHTML = vaultSvg('copy', 14);
					cpBtn.addEventListener('click', () =>
						copySecret(c.login.password, 'Password copied'),
					);
					acts.append(cpBtn);
				}
				const edBtn = vaultEl('button', 'vaultIconBtn');
				edBtn.type = 'button';
				edBtn.title = 'Edit login';
				edBtn.innerHTML = vaultSvg('edit', 14);
				edBtn.addEventListener('click', () => {
					VAULT_UI.pmTab = 'passwords';
					VAULT_UI.editor = { kind: 'login', cipher: c };
					VAULT_UI.hooks?.openShieldsPage?.('passwords');
				});
				acts.append(edBtn);
				row.append(acts);
				list.append(row);
			}
		}
		host.append(list);

		const footer = vaultEl('div', 'vaultBtnRow');
		footer.style.marginTop = '8px';
		const addBtn = vaultEl(
			'button',
			'vaultBtn vaultBtnPrimary vaultBtnSmall',
			'+ Add Login',
		);
		addBtn.type = 'button';
		addBtn.addEventListener('click', () => {
			VAULT_UI.pmTab = 'passwords';
			VAULT_UI.editor = { kind: 'login', cipher: null };
			VAULT_UI.hooks?.openShieldsPage?.('passwords');
		});
		footer.append(addBtn);
		host.append(footer);
		return;
	}

	if (VAULT_UI.pmTab === 'passkeys') {
		const passkeys = collectPasskeys(client, VAULT_UI.search);
		const list = vaultEl('div', 'vaultList');
		if (!passkeys.length) {
			list.append(vaultEl('div', 'vaultEmpty', 'No saved passkeys yet.'));
		} else {
			for (const pk of passkeys) {
				const row = vaultEl('div', 'vaultCipherRow');
				row.append(
					vaultEl(
						'div',
						'vaultCipherIcon',
						initialsOf(pk.rpId || pk.name, 'P'),
					),
				);
				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', pk.rpName || pk.rpId || pk.name),
				);
				info.append(
					vaultEl(
						'div',
						'vaultCipherSub',
						pk.userName || pk.userDisplayName || 'Passkey',
					),
				);
				row.append(info);
				list.append(row);
			}
		}
		host.append(list);
		return;
	}

	if (VAULT_UI.pmTab === 'notes') {
		const notes = client.searchCiphers(VAULT_UI.search, 2);
		const list = vaultEl('div', 'vaultList');
		if (!notes.length) {
			list.append(vaultEl('div', 'vaultEmpty', 'No secure notes yet.'));
		} else {
			for (const n of notes) {
				const row = vaultEl('div', 'vaultCipherRow');
				row.append(vaultEl('div', 'vaultCipherIcon', initialsOf(n.name, 'N')));
				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', n.name || 'Untitled Note'),
				);
				info.append(
					vaultEl(
						'div',
						'vaultCipherSub',
						(n.notes || '').slice(0, 60) || 'Empty',
					),
				);
				row.append(info);
				const acts = vaultEl('div', 'vaultCipherActions');
				if (n.notes) {
					const cp = vaultEl('button', 'vaultIconBtn');
					cp.type = 'button';
					cp.title = 'Copy note';
					cp.innerHTML = vaultSvg('copy', 14);
					cp.addEventListener('click', () =>
						copySecret(n.notes, 'Note copied'),
					);
					acts.append(cp);
				}
				const ed = vaultEl('button', 'vaultIconBtn');
				ed.type = 'button';
				ed.title = 'Edit note';
				ed.innerHTML = vaultSvg('edit', 14);
				ed.addEventListener('click', () => {
					VAULT_UI.pmTab = 'notes';
					VAULT_UI.editor = { kind: 'note', cipher: n };
					VAULT_UI.hooks?.openShieldsPage?.('passwords');
				});
				acts.append(ed);
				row.append(acts);
				list.append(row);
			}
		}
		host.append(list);
		const footer = vaultEl('div', 'vaultBtnRow');
		footer.style.marginTop = '8px';
		const addBtn = vaultEl(
			'button',
			'vaultBtn vaultBtnPrimary vaultBtnSmall',
			'+ Add Note',
		);
		addBtn.type = 'button';
		addBtn.addEventListener('click', () => {
			VAULT_UI.pmTab = 'notes';
			VAULT_UI.editor = { kind: 'note', cipher: null };
			VAULT_UI.hooks?.openShieldsPage?.('passwords');
		});
		footer.append(addBtn);
		host.append(footer);
		return;
	}

	if (VAULT_UI.pmTab === 'generator') {
		host.append(buildGeneratorWidget());
		return;
	}

	// Settings tab (compact)
	const settings = client.getSettings();
	const afRow = vaultEl('label', 'vaultCheckRow');
	afRow.append(vaultEl('span', '', 'Autofill logins'));
	const afCb = document.createElement('input');
	afCb.type = 'checkbox';
	afCb.checked = settings.autofillEnabled !== false;
	afCb.addEventListener('change', () => {
		client.updateSettings({ autofillEnabled: afCb.checked });
	});
	afRow.append(afCb);
	host.append(afRow);

	const saveRow = vaultEl('label', 'vaultCheckRow');
	saveRow.append(vaultEl('span', '', 'Offer to save passwords'));
	const saveCb = document.createElement('input');
	saveCb.type = 'checkbox';
	saveCb.checked = settings.offerToSave !== false;
	saveCb.addEventListener('change', () => {
		client.updateSettings({ offerToSave: saveCb.checked });
	});
	saveRow.append(saveCb);
	host.append(saveRow);

	const neverCount = (settings.neverSaveHosts || []).length;
	const neverInfo = vaultEl('div', 'vaultMetaRow');
	neverInfo.append(vaultEl('span', '', 'Never-saved sites'));
	neverInfo.append(vaultEl('span', '', String(neverCount)));
	host.append(neverInfo);

	const btns = vaultEl('div', 'vaultBtnRow');
	btns.style.marginTop = '8px';
	const expBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Export JSON');
	expBtn.type = 'button';
	expBtn.addEventListener('click', () => exportVaultJson(client));
	const mgrBtn = vaultEl(
		'button',
		'vaultBtn vaultBtnPrimary vaultBtnSmall',
		'All Settings',
	);
	mgrBtn.type = 'button';
	mgrBtn.addEventListener('click', () => {
		VAULT_UI.pmTab = 'settings';
		VAULT_UI.hooks?.openShieldsPage?.('passwords');
	});
	btns.append(expBtn, mgrBtn);
	host.append(btns);
}

function collectPasskeys(client, query) {
	const q = String(query || '')
		.trim()
		.toLowerCase();
	const out = [];
	for (const c of client.getCiphers()) {
		const creds = c.login?.fido2Credentials;
		if (!Array.isArray(creds)) continue;
		for (const pk of creds) {
			const item = { ...pk, cipherId: c.id, name: c.name };
			if (
				!q ||
				(item.rpId || '').toLowerCase().includes(q) ||
				(item.rpName || '').toLowerCase().includes(q) ||
				(item.userName || '').toLowerCase().includes(q) ||
				(item.name || '').toLowerCase().includes(q)
			) {
				out.push(item);
			}
		}
	}
	return out;
}

function buildGeneratorWidget() {
	const box = vaultEl('div');
	if (!VAULT_UI.genValue) generateCurrentSecret();

	const modeTabs = vaultEl('div', 'vaultTabs');
	for (const [id, label] of [
		['password', 'Password'],
		['passphrase', 'Passphrase'],
	]) {
		const b = vaultEl('button', 'vaultTabBtn', label);
		b.type = 'button';
		b.setAttribute('aria-selected', String(VAULT_UI.genMode === id));
		b.addEventListener('click', () => {
			VAULT_UI.genMode = id;
			generateCurrentSecret();
			const parent = box.parentElement;
			if (parent) {
				const next = buildGeneratorWidget();
				box.replaceWith(next);
			}
		});
		modeTabs.append(b);
	}
	box.append(modeTabs);

	const outBox = vaultEl('div', 'vaultGenBox');
	const valEl = vaultEl('div', 'vaultGenValue', VAULT_UI.genValue);
	const strengthBar = vaultEl('div', 'vaultStrengthBar');
	const strengthFill = vaultEl('div', 'vaultStrengthFill');
	strengthBar.append(strengthFill);
	const strengthLbl = vaultEl('div', 'vaultSubCaption');
	strengthLbl.style.margin = '0';

	const updateStrength = () => {
		const res = VAULT_UI.mod?.VaultCrypto?.evaluatePasswordStrength?.(
			VAULT_UI.genValue,
		) || { score: 3, label: 'Strong' };
		const pct = Math.max(15, Math.min(100, (res.score / 4) * 100));
		strengthFill.style.width = `${pct}%`;
		strengthFill.style.background =
			res.score >= 3
				? 'var(--pm-panel-good)'
				: res.score === 2
					? 'var(--pm-panel-warn)'
					: 'var(--pm-panel-bad)';
		strengthLbl.textContent = `Strength: ${res.label}`;
	};
	updateStrength();

	const btnRow = vaultEl('div', 'vaultBtnRow');
	btnRow.style.marginTop = '8px';
	const regenBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Regenerate');
	regenBtn.type = 'button';
	regenBtn.addEventListener('click', () => {
		generateCurrentSecret();
		valEl.textContent = VAULT_UI.genValue;
		updateStrength();
	});
	const copyBtn = vaultEl(
		'button',
		'vaultBtn vaultBtnPrimary vaultBtnSmall',
		'Copy',
	);
	copyBtn.type = 'button';
	copyBtn.addEventListener('click', () =>
		copySecret(VAULT_UI.genValue, 'Generated secret copied'),
	);
	btnRow.append(regenBtn, copyBtn);
	outBox.append(valEl, strengthBar, strengthLbl, btnRow);
	box.append(outBox);

	const regen = () => {
		generateCurrentSecret();
		valEl.textContent = VAULT_UI.genValue;
		updateStrength();
	};

	if (VAULT_UI.genMode === 'password') {
		const lenRow = vaultEl('label', 'vaultCheckRow');
		const lenLbl = vaultEl('span', '', `Length: ${VAULT_UI.genOpts.length}`);
		const range = document.createElement('input');
		range.type = 'range';
		range.min = '8';
		range.max = '64';
		range.value = String(VAULT_UI.genOpts.length);
		range.addEventListener('input', () => {
			VAULT_UI.genOpts.length = Number(range.value);
			lenLbl.textContent = `Length: ${VAULT_UI.genOpts.length}`;
			regen();
		});
		lenRow.append(lenLbl, range);
		box.append(lenRow);

		for (const [key, label] of [
			['uppercase', 'A-Z Uppercase'],
			['lowercase', 'a-z Lowercase'],
			['numbers', '0-9 Numbers'],
			['symbols', '!@#$ Symbols'],
			['avoidAmbiguous', 'Avoid ambiguous (0/O, 1/l)'],
		]) {
			const row = vaultEl('label', 'vaultCheckRow');
			row.append(vaultEl('span', '', label));
			const cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.checked = Boolean(VAULT_UI.genOpts[key]);
			cb.addEventListener('change', () => {
				VAULT_UI.genOpts[key] = cb.checked;
				regen();
			});
			row.append(cb);
			box.append(row);
		}
	} else {
		const wRow = vaultEl('label', 'vaultCheckRow');
		const wLbl = vaultEl('span', '', `Words: ${VAULT_UI.genOpts.words}`);
		const range = document.createElement('input');
		range.type = 'range';
		range.min = '3';
		range.max = '10';
		range.value = String(VAULT_UI.genOpts.words);
		range.addEventListener('input', () => {
			VAULT_UI.genOpts.words = Number(range.value);
			wLbl.textContent = `Words: ${VAULT_UI.genOpts.words}`;
			regen();
		});
		wRow.append(wLbl, range);
		box.append(wRow);

		for (const [key, label] of [
			['capitalize', 'Capitalize words'],
			['includeNumber', 'Include number'],
		]) {
			const row = vaultEl('label', 'vaultCheckRow');
			row.append(vaultEl('span', '', label));
			const cb = document.createElement('input');
			cb.type = 'checkbox';
			cb.checked = Boolean(VAULT_UI.genOpts[key]);
			cb.addEventListener('change', () => {
				VAULT_UI.genOpts[key] = cb.checked;
				regen();
			});
			row.append(cb);
			box.append(row);
		}
	}

	return box;
}

async function exportVaultJson(client) {
	try {
		const json = await client.exportEncryptedJson();
		const blob = new Blob([json], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `vault-export-${new Date().toISOString().slice(0, 10)}.json`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		vaultToast('Encrypted vault exported');
	} catch (err) {
		vaultToast(err?.message || 'Export failed');
	}
}

// ============================================================================
// 3. Full Brave-Inspired Password Manager Dialog (inside #shieldsPage)
// ============================================================================

function buildVaultPage() {
	const page = document.getElementById('shieldsPage');
	if (!page) return;
	page.dataset.view = 'passwords';
	page.replaceChildren();

	const wrap = vaultEl('div', 'vaultPage');

	// Top header bar
	const top = vaultEl('div', 'vaultPageTop');
	const titleWrap = vaultEl('div', 'vaultPageTitleWrap');
	const closeBtn = vaultEl('button', 'spClose vaultIconBtn');
	closeBtn.type = 'button';
	closeBtn.title = 'Close';
	closeBtn.setAttribute('aria-label', 'Close Password Manager');
	closeBtn.textContent = '×';
	closeBtn.style.fontSize = '18px';
	closeBtn.addEventListener('click', () => {
		VAULT_UI.editor = null;
		VAULT_UI.hooks?.closeShieldsPage?.();
	});
	const titleEl = vaultEl('h2', 'vaultPageTitle', 'Password Manager');
	titleEl.id = 'shieldsPageTitle';
	const isoPill = vaultEl('span', 'vaultIsoPill', 'STomp Vault');
	titleWrap.append(closeBtn, titleEl, isoPill);
	top.append(titleWrap);

	if (!VAULT_UI.mod) {
		wrap.append(
			top,
			vaultEl('p', 'vaultSubCaption', 'Loading encrypted vault…'),
		);
		page.append(wrap);
		ensureVaultModule().then(() => {
			if (isVaultPageOpen()) buildVaultPage();
		});
		return;
	}

	const client = VAULT_UI.client;
	const status = client.getStatus();

	if (status.state === 'unlocked') {
		const topActions = vaultEl('div', 'vaultBtnRow');
		if (status.mode === 'remote') {
			const syncBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Sync Now');
			syncBtn.type = 'button';
			syncBtn.addEventListener('click', async () => {
				syncBtn.disabled = true;
				try {
					await client.sync();
					vaultToast('Vault synced');
				} catch (err) {
					vaultToast(err?.message || 'Sync failed');
				}
				buildVaultPage();
			});
			topActions.append(syncBtn);
		}
		const lockBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Lock Vault');
		lockBtn.type = 'button';
		lockBtn.addEventListener('click', () => {
			client.lock();
			hideVaultAutofill();
			buildVaultPage();
		});
		topActions.append(lockBtn);
		top.append(topActions);
	}
	wrap.append(top);

	// Lock / Sign-In screen when not unlocked
	if (status.state !== 'unlocked') {
		const lockCard = vaultEl('div', 'vaultLockCard');
		lockCard.innerHTML = vaultSvg('lock', 36);
		lockCard.append(
			vaultEl(
				'h3',
				'',
				status.state === 'locked' ? 'Vault Locked' : 'Sign In to STomp Vault',
			),
		);
		lockCard.append(
			vaultEl(
				'p',
				'vaultSubCaption',
				status.state === 'locked'
					? `Enter your master password to unlock ${status.email || 'your encrypted vault'}.`
					: 'Open Account from the menu to sign in, or unlock a local encrypted vault below.',
			),
		);
		if (status.state === 'locked') {
			const form = document.createElement('form');
			form.autocomplete = 'off';
			const pw = vaultEl('input', 'vaultInput');
			pw.type = 'password';
			pw.required = true;
			pw.placeholder = 'Master password';
			pw.style.marginBottom = '10px';
			const errEl = vaultEl('div', 'vaultMsg');
			errEl.hidden = true;
			const btn = vaultEl('button', 'vaultBtn vaultBtnPrimary', 'Unlock Vault');
			btn.type = 'submit';
			btn.style.width = '100%';
			form.append(pw, errEl, btn);
			form.addEventListener('submit', async (e) => {
				e.preventDefault();
				btn.disabled = true;
				errEl.hidden = true;
				try {
					await client.unlock(pw.value);
					syncVaultMenuBadges();
					buildVaultPage();
				} catch (err) {
					errEl.dataset.tone = 'error';
					errEl.textContent = err?.message || 'Incorrect master password.';
					errEl.hidden = false;
					btn.disabled = false;
				}
			});
			lockCard.append(form);
		} else {
			const btn = vaultEl(
				'button',
				'vaultBtn vaultBtnPrimary',
				'Open Account Sign-In',
			);
			btn.type = 'button';
			btn.addEventListener('click', () => {
				VAULT_UI.hooks?.closeShieldsPage?.();
				const anchor =
					document.getElementById('toolAccount') ||
					document.getElementById('toolMenu') ||
					document.getElementById('settingsTab');
				if (anchor) {
					VAULT_UI.hooks?.openMenu?.(anchor);
					const acct = document.getElementById('menuAccount');
					if (acct) VAULT_UI.hooks?.openSubmenu?.(acct);
				}
			});
			lockCard.append(btn);
		}
		wrap.append(lockCard);
		page.append(wrap);
		return;
	}

	// Search + Add bar
	const bar = vaultEl('div', 'vaultPageBar');
	const search = vaultEl('input', 'vaultInput');
	search.type = 'search';
	search.placeholder = 'Search saved logins, passkeys, and secure notes…';
	search.value = VAULT_UI.search;
	search.addEventListener('input', () => {
		VAULT_UI.search = search.value;
		renderVaultPageContent(contentHost);
	});
	const addLoginBtn = vaultEl(
		'button',
		'vaultBtn vaultBtnPrimary',
		'+ Add Login',
	);
	addLoginBtn.type = 'button';
	addLoginBtn.addEventListener('click', () => {
		VAULT_UI.pmTab = 'passwords';
		VAULT_UI.editor = { kind: 'login', cipher: null };
		buildVaultPage();
	});
	const addNoteBtn = vaultEl('button', 'vaultBtn', '+ Add Note');
	addNoteBtn.type = 'button';
	addNoteBtn.addEventListener('click', () => {
		VAULT_UI.pmTab = 'notes';
		VAULT_UI.editor = { kind: 'note', cipher: null };
		buildVaultPage();
	});
	bar.append(search, addLoginBtn, addNoteBtn);
	wrap.append(bar);

	// Tabs
	const tabs = vaultEl('div', 'vaultTabs');
	tabs.setAttribute('role', 'tablist');
	for (const [id, label] of [
		['passwords', 'Passwords'],
		['passkeys', 'Passkeys'],
		['notes', 'Secure Notes'],
		['generator', 'Generator'],
		['settings', 'Settings'],
	]) {
		const b = vaultEl('button', 'vaultTabBtn', label);
		b.type = 'button';
		b.setAttribute('role', 'tab');
		b.setAttribute('aria-selected', String(VAULT_UI.pmTab === id));
		b.addEventListener('click', () => {
			VAULT_UI.pmTab = id;
			VAULT_UI.editor = null;
			for (const child of tabs.children) {
				child.setAttribute('aria-selected', String(child === b));
			}
			renderVaultPageContent(contentHost);
		});
		tabs.append(b);
	}
	wrap.append(tabs);

	const contentHost = vaultEl('div');
	renderVaultPageContent(contentHost);
	wrap.append(contentHost);

	page.append(wrap);
}

function renderVaultPageContent(host) {
	host.replaceChildren();
	const client = VAULT_UI.client;
	const mod = VAULT_UI.mod;
	if (!client || !mod) return;

	if (VAULT_UI.editor) {
		host.append(buildCipherEditor(VAULT_UI.editor, client));
	}

	if (VAULT_UI.pmTab === 'passwords') {
		const logins = client.searchCiphers(VAULT_UI.search, 1);
		const grid = vaultEl('div', 'vaultPageGrid');
		if (!logins.length) {
			grid.append(
				vaultEl(
					'div',
					'vaultEmpty',
					VAULT_UI.search
						? 'No logins match your search.'
						: 'No saved passwords yet. Click "+ Add Login" or sign in on a site to save one.',
				),
			);
		} else {
			for (const c of logins) {
				const row = vaultEl('div', 'vaultCipherRow');
				const siteUri = c.login?.uris?.[0]?.uri || '';
				const siteHost = hostFromUrl(siteUri);
				row.append(
					vaultEl(
						'div',
						'vaultCipherIcon',
						initialsOf(c.name || siteHost, 'L'),
					),
				);

				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', c.name || siteHost || 'Login'),
				);
				info.append(
					vaultEl(
						'div',
						'vaultCipherSub',
						[c.login?.username, siteHost].filter(Boolean).join(' · ') ||
							'No details',
					),
				);
				row.append(info);

				const acts = vaultEl('div', 'vaultCipherActions');
				if (c.login?.totp) {
					acts.append(createTotpPill(c.login.totp));
				}
				if (c.login?.username) {
					const cpUser = vaultEl('button', 'vaultBtn vaultBtnSmall', 'User');
					cpUser.type = 'button';
					cpUser.title = 'Copy username';
					cpUser.addEventListener('click', () =>
						copySecret(c.login.username, 'Username copied'),
					);
					acts.append(cpUser);
				}
				if (c.login?.password) {
					const cpPw = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Password');
					cpPw.type = 'button';
					cpPw.title = 'Copy password';
					cpPw.addEventListener('click', () =>
						copySecret(c.login.password, 'Password copied'),
					);
					acts.append(cpPw);
				}
				const edBtn = vaultEl('button', 'vaultIconBtn');
				edBtn.type = 'button';
				edBtn.title = 'Edit login';
				edBtn.innerHTML = vaultSvg('edit', 14);
				edBtn.addEventListener('click', () => {
					VAULT_UI.editor = { kind: 'login', cipher: c };
					renderVaultPageContent(host);
				});
				const delBtn = vaultEl('button', 'vaultIconBtn');
				delBtn.type = 'button';
				delBtn.title = 'Delete login';
				delBtn.innerHTML = vaultSvg('trash', 14);
				delBtn.addEventListener('click', async () => {
					await client.deleteCipher(c.id);
					vaultToast('Login deleted');
					renderVaultPageContent(host);
				});
				acts.append(edBtn, delBtn);
				row.append(acts);
				grid.append(row);
			}
		}
		host.append(grid);
		return;
	}

	if (VAULT_UI.pmTab === 'passkeys') {
		const passkeys = collectPasskeys(client, VAULT_UI.search);
		const grid = vaultEl('div', 'vaultPageGrid');
		if (!passkeys.length) {
			grid.append(
				vaultEl('div', 'vaultEmpty', 'No passkeys synced in your vault yet.'),
			);
		} else {
			for (const pk of passkeys) {
				const row = vaultEl('div', 'vaultCipherRow');
				row.append(
					vaultEl(
						'div',
						'vaultCipherIcon',
						initialsOf(pk.rpId || pk.name, 'P'),
					),
				);
				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', pk.rpName || pk.rpId || pk.name),
				);
				info.append(
					vaultEl(
						'div',
						'vaultCipherSub',
						[pk.userName, pk.rpId].filter(Boolean).join(' · '),
					),
				);
				row.append(info);
				grid.append(row);
			}
		}
		host.append(grid);
		return;
	}

	if (VAULT_UI.pmTab === 'notes') {
		const notes = client.searchCiphers(VAULT_UI.search, 2);
		const grid = vaultEl('div', 'vaultPageGrid');
		if (!notes.length) {
			grid.append(vaultEl('div', 'vaultEmpty', 'No secure notes yet.'));
		} else {
			for (const n of notes) {
				const row = vaultEl('div', 'vaultCipherRow');
				row.append(vaultEl('div', 'vaultCipherIcon', initialsOf(n.name, 'N')));
				const info = vaultEl('div', 'vaultCipherInfo');
				info.append(
					vaultEl('div', 'vaultCipherName', n.name || 'Untitled Note'),
				);
				info.append(
					vaultEl('div', 'vaultCipherSub', (n.notes || '').slice(0, 90)),
				);
				row.append(info);
				const acts = vaultEl('div', 'vaultCipherActions');
				if (n.notes) {
					const cp = vaultEl('button', 'vaultIconBtn');
					cp.type = 'button';
					cp.title = 'Copy note';
					cp.innerHTML = vaultSvg('copy', 14);
					cp.addEventListener('click', () =>
						copySecret(n.notes, 'Note copied'),
					);
					acts.append(cp);
				}
				const ed = vaultEl('button', 'vaultIconBtn');
				ed.type = 'button';
				ed.title = 'Edit note';
				ed.innerHTML = vaultSvg('edit', 14);
				ed.addEventListener('click', () => {
					VAULT_UI.editor = { kind: 'note', cipher: n };
					renderVaultPageContent(host);
				});
				const del = vaultEl('button', 'vaultIconBtn');
				del.type = 'button';
				del.title = 'Delete note';
				del.innerHTML = vaultSvg('trash', 14);
				del.addEventListener('click', async () => {
					await client.deleteCipher(n.id);
					vaultToast('Note deleted');
					renderVaultPageContent(host);
				});
				acts.append(ed, del);
				row.append(acts);
				grid.append(row);
			}
		}
		host.append(grid);
		return;
	}

	if (VAULT_UI.pmTab === 'generator') {
		const card = vaultEl('div', 'vaultPageCard');
		card.append(buildGeneratorWidget());
		host.append(card);
		return;
	}

	// Settings tab (full)
	const settings = client.getSettings();
	const health = client.getPasswordHealth();
	const totalLogins = client
		.getCiphers()
		.filter((c) => c.type === 1 && !c.deletedDate).length;

	const healthGrid = vaultEl('div', 'vaultHealthGrid');
	for (const [num, label] of [
		[totalLogins, 'Total Logins'],
		[(health.weak || []).length, 'Weak'],
		[(health.reused || []).length, 'Reused'],
		[`${health.score ?? 100}%`, 'Health Score'],
	]) {
		const st = vaultEl('div', 'vaultHealthStat');
		st.append(vaultEl('div', 'vaultHealthNum', String(num)));
		st.append(vaultEl('div', 'vaultHealthLabel', label));
		healthGrid.append(st);
	}
	host.append(healthGrid);

	const prefsCard = vaultEl('div', 'vaultPageCard');
	prefsCard.style.marginBottom = '12px';

	const afRow = vaultEl('label', 'vaultCheckRow');
	afRow.append(vaultEl('span', '', 'Enable in-page Autofill dropdown'));
	const afCb = document.createElement('input');
	afCb.type = 'checkbox';
	afCb.checked = settings.autofillEnabled !== false;
	afCb.addEventListener('change', () => {
		client.updateSettings({ autofillEnabled: afCb.checked });
	});
	afRow.append(afCb);
	prefsCard.append(afRow);

	const saveRow = vaultEl('label', 'vaultCheckRow');
	saveRow.append(
		vaultEl('span', '', 'Offer to save & update passwords on submit'),
	);
	const saveCb = document.createElement('input');
	saveCb.type = 'checkbox';
	saveCb.checked = settings.offerToSave !== false;
	saveCb.addEventListener('change', () => {
		client.updateSettings({ offerToSave: saveCb.checked });
	});
	saveRow.append(saveCb);
	prefsCard.append(saveRow);

	const ioRow = vaultEl('div', 'vaultBtnRow');
	ioRow.style.marginTop = '10px';
	const expBtn = vaultEl('button', 'vaultBtn', 'Export Encrypted JSON');
	expBtn.type = 'button';
	expBtn.addEventListener('click', () => exportVaultJson(client));

	const impInput = document.createElement('input');
	impInput.type = 'file';
	impInput.accept = 'application/json,.json';
	impInput.hidden = true;
	impInput.addEventListener('change', async () => {
		const file = impInput.files?.[0];
		if (!file) return;
		try {
			const text = await file.text();
			const res = await client.importEncryptedJson(text);
			vaultToast(`Imported ${res?.imported ?? 'vault'} item(s)`);
			buildVaultPage();
		} catch (err) {
			vaultToast(err?.message || 'Import failed');
		}
		impInput.value = '';
	});
	const impBtn = vaultEl('button', 'vaultBtn', 'Import Encrypted JSON');
	impBtn.type = 'button';
	impBtn.addEventListener('click', () => impInput.click());
	ioRow.append(expBtn, impBtn, impInput);
	prefsCard.append(ioRow);
	host.append(prefsCard);

	// Never-saved sites
	const neverCard = vaultEl('div', 'vaultPageCard');
	neverCard.append(vaultEl('div', 'vaultSubTitle', 'Never-Saved Sites'));
	const neverList = settings.neverSaveHosts || [];
	if (!neverList.length) {
		neverCard.append(
			vaultEl(
				'p',
				'vaultSubCaption',
				'No sites are excluded from password saving.',
			),
		);
	} else {
		for (const h of neverList) {
			const r = vaultEl('div', 'vaultMetaRow');
			r.append(vaultEl('span', '', h));
			const rm = vaultEl(
				'button',
				'vaultBtn vaultBtnSmall vaultBtnDanger',
				'Remove',
			);
			rm.type = 'button';
			rm.addEventListener('click', () => {
				client.removeNeverSaveHost(h);
				renderVaultPageContent(host);
			});
			r.append(rm);
			neverCard.append(r);
		}
	}
	host.append(neverCard);
}

function buildCipherEditor(editor, client) {
	const box = vaultEl('div', 'vaultEditorOverlay');
	const isLogin = editor.kind === 'login';
	const c = editor.cipher;

	const head = vaultEl('div', 'vaultEditorHead');
	head.append(
		vaultEl(
			'h4',
			'',
			c
				? isLogin
					? 'Edit Login'
					: 'Edit Secure Note'
				: isLogin
					? 'Add New Login'
					: 'Add Secure Note',
		),
	);
	const cancelX = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Cancel');
	cancelX.type = 'button';
	cancelX.addEventListener('click', () => {
		VAULT_UI.editor = null;
		buildVaultPage();
	});
	head.append(cancelX);
	box.append(head);

	const form = document.createElement('form');
	form.autocomplete = 'off';

	const nameField = vaultEl('div', 'vaultField');
	nameField.append(vaultEl('label', 'vaultFieldLabel', 'Title'));
	const nameInput = vaultEl('input', 'vaultInput');
	nameInput.required = true;
	nameInput.value = c?.name || '';
	nameInput.placeholder = isLogin ? 'e.g. GitHub' : 'Note title';
	nameField.append(nameInput);
	form.append(nameField);

	let urlInput = null;
	let userInput = null;
	let pwInput = null;
	let totpInput = null;

	if (isLogin) {
		const urlField = vaultEl('div', 'vaultField');
		urlField.append(vaultEl('label', 'vaultFieldLabel', 'Site URL'));
		urlInput = vaultEl('input', 'vaultInput');
		urlInput.type = 'text';
		urlInput.value =
			c?.login?.uris?.[0]?.uri ||
			(!c ? VAULT_UI.hooks?.getActiveUrl?.() || '' : '');
		urlInput.placeholder = 'https://example.com';
		urlField.append(urlInput);
		form.append(urlField);

		const userField = vaultEl('div', 'vaultField');
		userField.append(vaultEl('label', 'vaultFieldLabel', 'Username / Email'));
		userInput = vaultEl('input', 'vaultInput');
		userInput.type = 'text';
		userInput.value = c?.login?.username || '';
		userInput.placeholder = 'you@example.com';
		userField.append(userInput);
		form.append(userField);

		const pwField = vaultEl('div', 'vaultField');
		pwField.append(vaultEl('label', 'vaultFieldLabel', 'Password'));
		const pwRow = vaultEl('div', 'vaultInputRow');
		pwInput = vaultEl('input', 'vaultInput');
		pwInput.type = 'password';
		pwInput.value = c?.login?.password || '';
		pwInput.placeholder = 'Password';
		const eyeBtn = vaultEl('button', 'vaultIconBtn');
		eyeBtn.type = 'button';
		eyeBtn.title = 'Show / hide password';
		eyeBtn.innerHTML = vaultSvg('eye', 15);
		eyeBtn.addEventListener('click', () => {
			pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
		});
		const genBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Generate');
		genBtn.type = 'button';
		genBtn.addEventListener('click', () => {
			pwInput.value = VAULT_UI.mod.VaultCrypto.generatePassword({
				length: 20,
				uppercase: true,
				lowercase: true,
				numbers: true,
				symbols: true,
			});
			pwInput.type = 'text';
		});
		pwRow.append(pwInput, eyeBtn, genBtn);
		pwField.append(pwRow);
		form.append(pwField);

		const totpField = vaultEl('div', 'vaultField');
		const totpLabel = vaultEl('label', 'vaultFieldLabel');
		totpLabel.append(
			vaultEl('span', '', 'TOTP Authenticator Secret (optional)'),
		);
		const livePreview = vaultEl('span');
		totpLabel.append(livePreview);
		totpField.append(totpLabel);
		totpInput = vaultEl('input', 'vaultInput');
		totpInput.type = 'text';
		totpInput.value = c?.login?.totp || '';
		totpInput.placeholder = 'Base32 secret or otpauth://totp/...';
		const refreshTotpPreview = () => {
			livePreview.replaceChildren();
			const val = totpInput.value.trim();
			if (val) livePreview.append(createTotpPill(val));
		};
		totpInput.addEventListener('input', refreshTotpPreview);
		refreshTotpPreview();
		totpField.append(totpInput);
		form.append(totpField);
	}

	const notesField = vaultEl('div', 'vaultField');
	notesField.append(vaultEl('label', 'vaultFieldLabel', 'Notes'));
	const notesInput = vaultEl('textarea', 'vaultTextarea');
	notesInput.value = c?.notes || '';
	notesInput.placeholder = isLogin
		? 'Optional notes…'
		: 'Write your encrypted note…';
	notesField.append(notesInput);
	form.append(notesField);

	const row = vaultEl('div', 'vaultBtnRow');
	const saveBtn = vaultEl(
		'button',
		'vaultBtn vaultBtnPrimary',
		c ? 'Save Changes' : 'Save',
	);
	saveBtn.type = 'submit';
	row.append(saveBtn);

	if (c) {
		const delBtn = vaultEl('button', 'vaultBtn vaultBtnDanger', 'Delete');
		delBtn.type = 'button';
		delBtn.addEventListener('click', async () => {
			await client.deleteCipher(c.id);
			VAULT_UI.editor = null;
			vaultToast('Item deleted');
			buildVaultPage();
		});
		row.append(delBtn);
	}
	form.append(row);

	form.addEventListener('submit', async (e) => {
		e.preventDefault();
		saveBtn.disabled = true;
		try {
			if (isLogin) {
				const uriVal = urlInput.value.trim();
				const payload = {
					type: 1,
					name: nameInput.value.trim() || hostFromUrl(uriVal) || 'Login',
					favorite: Boolean(c?.favorite),
					notes: notesInput.value || undefined,
					login: {
						username: userInput.value.trim(),
						password: pwInput.value,
						totp: totpInput.value.trim() || undefined,
						uris: uriVal ? [{ uri: uriVal }] : [],
						...(c?.login?.fido2Credentials && {
							fido2Credentials: c.login.fido2Credentials,
						}),
					},
				};
				if (c) await client.updateCipher(c.id, payload);
				else await client.createCipher(payload);
			} else {
				const payload = {
					type: 2,
					name: nameInput.value.trim() || 'Secure Note',
					favorite: Boolean(c?.favorite),
					notes: notesInput.value,
					secureNote: { type: 0 },
				};
				if (c) await client.updateCipher(c.id, payload);
				else await client.createCipher(payload);
			}
			VAULT_UI.editor = null;
			vaultToast(c ? 'Saved changes' : 'Added to vault');
			buildVaultPage();
		} catch (err) {
			vaultToast(err?.message || 'Save failed');
			saveBtn.disabled = false;
		}
	});

	box.append(form);
	return box;
}

// ============================================================================
// 4. In-Page Autofill Dropdown & Save / Update Password Bar
// ============================================================================

function computeInputScreenRect(input, tabElement) {
	const rect = input.getBoundingClientRect();
	let left = rect.left;
	let top = rect.bottom + 4;
	const width = rect.width;

	// If input lives inside an iframe (SW mode), add the iframe's screen offset
	if (input.ownerDocument !== document && tabElement) {
		try {
			const frameRect = tabElement.getBoundingClientRect();
			left += frameRect.left;
			top += frameRect.top;
		} catch {
			// cross-origin frame rect unavailable
		}
	}
	return { left, top, width };
}

function hideVaultAutofill() {
	if (VAULT_UI.autofillHideTimer) {
		clearTimeout(VAULT_UI.autofillHideTimer);
		VAULT_UI.autofillHideTimer = 0;
	}
	const popup = document.getElementById('pmAutofillPopup');
	if (!popup) return;
	popup.classList.add('hidden');
	popup.setAttribute('aria-hidden', 'true');
	popup.replaceChildren();
	VAULT_UI.autofillTarget = null;
}

function showAutofillPopup({ input, form, url, tabElement }) {
	const popup = document.getElementById('pmAutofillPopup');
	const client = VAULT_UI.client;
	const mod = VAULT_UI.mod;
	if (!popup || !client || !mod || !input) return;

	const settings = client.getSettings();
	if (settings.autofillEnabled === false) return;

	const status = client.getStatus();
	if (status.state === 'signed_out') return;

	popup.replaceChildren();
	VAULT_UI.autofillTarget = input;

	const fillTarget = form || {
		usernameInput: input.type === 'password' ? null : input,
		passwordInput: input.type === 'password' ? input : null,
	};

	const head = vaultEl('div', 'vaultAutofillHead');
	head.append(vaultEl('span', '', 'STomp Vault'));
	head.append(vaultEl('span', '', hostFromUrl(url)));
	popup.append(head);

	if (status.state === 'locked') {
		const unlockItem = vaultEl('button', 'vaultAutofillItem');
		unlockItem.type = 'button';
		unlockItem.innerHTML = `${vaultSvg('lock', 15)}<span>Unlock STomp Vault to autofill</span>`;
		unlockItem.addEventListener('mousedown', (e) => e.preventDefault());
		unlockItem.addEventListener('click', () => {
			hideVaultAutofill();
			VAULT_UI.hooks?.openShieldsPage?.('passwords');
		});
		popup.append(unlockItem);
	} else {
		const matches = mod.AutofillEngine.matchCredentialsForUrl(
			url,
			client.getCiphers(),
			settings.neverSaveHosts,
		);
		const isSignup =
			Boolean(form?.isSignup) ||
			(input.autocomplete || '').toLowerCase().includes('new-password');

		if (!matches.length && !isSignup) {
			hideVaultAutofill();
			return;
		}

		for (const c of matches.slice(0, 6)) {
			const item = vaultEl('button', 'vaultAutofillItem');
			item.type = 'button';
			item.append(
				vaultEl(
					'div',
					'vaultCipherIcon',
					initialsOf(c.name || hostFromUrl(url), 'L'),
				),
			);
			const info = vaultEl('div', 'vaultCipherInfo');
			info.append(
				vaultEl(
					'div',
					'vaultCipherName',
					c.login?.username || c.name || 'Saved login',
				),
			);
			info.append(vaultEl('div', 'vaultCipherSub', c.name || hostFromUrl(url)));
			item.append(info);
			item.addEventListener('mousedown', (e) => e.preventDefault());
			item.addEventListener('click', () => {
				mod.AutofillEngine.fillCredentials(fillTarget, {
					username: c.login?.username || '',
					password: c.login?.password || '',
				});
				client.touchActivity();
				hideVaultAutofill();
			});
			popup.append(item);
		}

		if (isSignup || !matches.length) {
			const genItem = vaultEl('button', 'vaultAutofillItem');
			genItem.type = 'button';
			genItem.innerHTML = `${vaultSvg('key', 15)}<span>Generate Strong Password</span>`;
			genItem.addEventListener('mousedown', (e) => e.preventDefault());
			genItem.addEventListener('click', () => {
				const pw = mod.VaultCrypto.generatePassword({
					length: 20,
					uppercase: true,
					lowercase: true,
					numbers: true,
					symbols: true,
				});
				mod.AutofillEngine.fillCredentials(fillTarget, { password: pw });
				if (form?.confirmPasswordInput) {
					mod.AutofillEngine.fillCredentials(
						{ passwordInput: form.confirmPasswordInput },
						{ password: pw },
					);
				}
				copySecret(pw, 'Generated password filled & copied');
				hideVaultAutofill();
			});
			popup.append(genItem);
		}
	}

	const pos = computeInputScreenRect(input, tabElement);
	const clampedLeft = Math.max(8, Math.min(window.innerWidth - 260, pos.left));
	const clampedTop = Math.max(8, Math.min(window.innerHeight - 160, pos.top));
	popup.style.left = `${Math.round(clampedLeft)}px`;
	popup.style.top = `${Math.round(clampedTop)}px`;
	popup.style.minWidth = `${Math.max(240, Math.min(340, Math.round(pos.width || 240)))}px`;
	popup.classList.remove('hidden');
	popup.setAttribute('aria-hidden', 'false');
}

function autofillIntoActiveTab(cipher) {
	const mod = VAULT_UI.mod;
	const tab = VAULT_UI.hooks?.getActiveTab?.();
	if (!mod || !tab) return;
	const root = getTabDomRoot(tab);
	if (!root) {
		copySecret(cipher.login?.password || '', 'Password copied');
		return;
	}
	const forms = mod.AutofillEngine.detectLoginForms(root);
	if (!forms.length) {
		copySecret(cipher.login?.password || '', 'Password copied');
		return;
	}
	mod.AutofillEngine.fillCredentials(forms[0], {
		username: cipher.login?.username || '',
		password: cipher.login?.password || '',
	});
	VAULT_UI.client?.touchActivity?.();
	vaultToast('Credentials autofilled');
}

function hideSaveBar() {
	const bar = document.getElementById('pmSaveBar');
	if (!bar) return;
	bar.classList.add('hidden');
	bar.setAttribute('aria-hidden', 'true');
	bar.replaceChildren();
	VAULT_UI.savePrompt = null;
}

function handleSubmittedCredentials({ url, username, password }) {
	const client = VAULT_UI.client;
	const mod = VAULT_UI.mod;
	if (!client || !mod || !password || !url) return;
	const settings = client.getSettings();
	if (settings.offerToSave === false) return;
	if (!client.isUnlocked()) return;
	if (client.isNeverSaveUrl(url)) return;

	const host = hostFromUrl(url);
	if (!host) return;

	const existing = mod.AutofillEngine.matchCredentialsForUrl(
		url,
		client.getCiphers(),
		settings.neverSaveHosts,
	);
	const sameUser = existing.find(
		(c) =>
			(c.login?.username || '').toLowerCase() ===
			(username || '').toLowerCase(),
	);
	if (sameUser && sameUser.login?.password === password) return;

	const bar = document.getElementById('pmSaveBar');
	if (!bar) return;
	bar.replaceChildren();

	const isUpdate = Boolean(sameUser);
	bar.append(
		vaultEl(
			'div',
			'vaultSaveBarTitle',
			isUpdate ? `Update password for ${host}?` : `Save password for ${host}?`,
		),
	);
	bar.append(
		vaultEl(
			'div',
			'vaultSaveBarSub',
			username
				? `Account: ${username}`
				: 'Store encrypted in your STomp Vault.',
		),
	);

	const row = vaultEl('div', 'vaultBtnRow');
	const saveBtn = vaultEl(
		'button',
		'vaultBtn vaultBtnPrimary vaultBtnSmall',
		isUpdate ? 'Update' : 'Save',
	);
	saveBtn.type = 'button';
	saveBtn.addEventListener('click', async () => {
		saveBtn.disabled = true;
		try {
			if (isUpdate && sameUser) {
				await client.updateCipher(sameUser.id, {
					login: { ...sameUser.login, password },
				});
				vaultToast(`Updated password for ${host}`);
			} else {
				await client.createCipher({
					type: 1,
					name: host,
					favorite: false,
					login: {
						username: username || '',
						password,
						uris: [{ uri: url }],
					},
				});
				vaultToast(`Saved password for ${host}`);
			}
			hideSaveBar();
		} catch (err) {
			vaultToast(err?.message || 'Could not save password');
			saveBtn.disabled = false;
		}
	});
	row.append(saveBtn);

	if (!isUpdate) {
		const neverBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Never');
		neverBtn.type = 'button';
		neverBtn.addEventListener('click', () => {
			client.addNeverSaveHost(url);
			hideSaveBar();
			vaultToast(`Won't ask for ${host}`);
		});
		row.append(neverBtn);
	}

	const dismissBtn = vaultEl('button', 'vaultBtn vaultBtnSmall', 'Dismiss');
	dismissBtn.type = 'button';
	dismissBtn.addEventListener('click', hideSaveBar);
	row.append(dismissBtn);

	bar.append(row);
	bar.classList.remove('hidden');
	bar.setAttribute('aria-hidden', 'false');
}

function getTabDomRoot(tab) {
	if (!tab) return null;
	// Worker mode: ShadowFrame -> ViewportHost
	if (tab.shadow?.viewport) {
		return tab.shadow.viewport.rootEl || tab.shadow.viewport.shadowRoot || null;
	}
	// SW mode: iframe contentDocument (when same-origin accessible)
	if (tab.element?.tagName === 'IFRAME') {
		try {
			return tab.element.contentDocument || null;
		} catch {
			return null;
		}
	}
	return null;
}

function attachWatcherToRoot(tab, root) {
	if (!root || !VAULT_UI.mod?.AutofillEngine?.attachFormWatcher) return;
	const prev = VAULT_UI.watchers.get(tab);
	if (prev?.root === root) return;
	prev?.detach?.();

	const getUrl = () =>
		tab.url || tab.reported || VAULT_UI.hooks?.getActiveUrl?.() || '';
	const detach = VAULT_UI.mod.AutofillEngine.attachFormWatcher(root, {
		getUrl,
		onFocusField: (info) => {
			if (!info?.input) return;
			showAutofillPopup({
				...info,
				url: getUrl(),
				tabElement: tab.element,
			});
			const onBlur = () => {
				VAULT_UI.autofillHideTimer = setTimeout(hideVaultAutofill, 180);
			};
			info.input.addEventListener('blur', onBlur, { once: true });
		},
		onSubmitCredentials: (creds) => {
			handleSubmittedCredentials(creds);
		},
	});
	VAULT_UI.watchers.set(tab, { root, detach });
}

function attachVaultToTab(tab) {
	if (!tab) return;
	ensureVaultModule().then((mod) => {
		if (!mod) return;
		const root = getTabDomRoot(tab);
		if (root) attachWatcherToRoot(tab, root);
		if (tab.element?.tagName === 'IFRAME' && !tab._vaultIframeBound) {
			tab._vaultIframeBound = true;
			tab.element.addEventListener('load', () => {
				const doc = getTabDomRoot(tab);
				if (doc) attachWatcherToRoot(tab, doc);
			});
		}
	});
}

function detachVaultFromTab(tab) {
	const rec = VAULT_UI.watchers.get(tab);
	if (rec) {
		rec.detach?.();
		VAULT_UI.watchers.delete(tab);
	}
}

// ============================================================================
// 5. Initialization (called by pm/main.js)
// ============================================================================

function initVaultUI(hooks) {
	VAULT_UI.hooks = hooks;
	syncVaultMenuBadges();
	// Preload vault engine in the background so badges and autofill are ready
	ensureVaultModule();

	// Clicking toolbar account pill opens the menu directly into the Account submenu
	const pill = document.getElementById('toolAccount');
	if (pill) {
		pill.addEventListener('click', () => {
			hooks.openMenu?.(pill);
			const acct = document.getElementById('menuAccount');
			if (acct) hooks.openSubmenu?.(acct);
		});
	}

	// Dismiss autofill popup on Escape or outside click
	document.addEventListener(
		'pointerdown',
		(e) => {
			const popup = document.getElementById('pmAutofillPopup');
			if (
				popup &&
				!popup.classList.contains('hidden') &&
				!popup.contains(e.target) &&
				e.target !== VAULT_UI.autofillTarget
			) {
				hideVaultAutofill();
			}
		},
		true,
	);
	document.addEventListener(
		'keydown',
		(e) => {
			if (e.key === 'Escape') {
				hideVaultAutofill();
				hideSaveBar();
			}
		},
		true,
	);
}

Object.assign(window, {
	initVaultUI,
	buildAccountSubmenu,
	buildPasswordsSubmenu,
	buildVaultPage,
	syncVaultMenuBadges,
	attachVaultToTab,
	detachVaultFromTab,
	hideVaultAutofill,
});
