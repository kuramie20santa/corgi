/* ===========================================================
   Atlas — Country Guesser
   =========================================================== */

(() => {
  'use strict';

  const STORAGE_KEY = 'corgiworld.records.v1';
  const SETTINGS_KEY = 'corgiworld.settings.v1';
  const LEGACY_STORAGE_KEY = 'atlas.records.v1';
  const LEGACY_SETTINGS_KEY = 'atlas.settings.v1';
  // Migrate old keys forward if present (from when the app was called Atlas)
  ['records', 'settings'].forEach(() => {
    [[LEGACY_STORAGE_KEY, STORAGE_KEY], [LEGACY_SETTINGS_KEY, SETTINGS_KEY]].forEach(([from, to]) => {
      const old = localStorage.getItem(from);
      if (old && !localStorage.getItem(to)) localStorage.setItem(to, old);
    });
  });
  const MAP_URL = 'https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json';

  const MODES = {
    'capital-to-country': { label: 'Capital → Country', short: 'Capital', hasOptions: true },
    'country-to-capital': { label: 'Country → Capital', short: 'Country', hasOptions: true },
    'flag':               { label: 'Flag → Country',    short: 'Flag',    hasOptions: true },
    'map':                { label: 'Map Click',         short: 'Map',     hasOptions: false },
    'timed':              { label: 'Timed Challenge',   short: 'Timed',   hasOptions: true, timed: true }
  };

  // ------- Persistence -------
  const records = loadJSON(STORAGE_KEY, {
    best: {}, games: 0, totalCorrect: 0, totalAsked: 0, longestStreak: 0
  });
  const settings = loadJSON(SETTINGS_KEY, {
    difficulty: 'easy', rounds: 10, theme: 'light', sound: true
  });

  function loadJSON(key, fallback) {
    try { return Object.assign({}, fallback, JSON.parse(localStorage.getItem(key) || '{}')); }
    catch { return fallback; }
  }
  function saveRecords() { localStorage.setItem(STORAGE_KEY, JSON.stringify(records)); }
  function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

  // ------- DOM refs -------
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const screens = {
    landing: $('#screen-landing'),
    auth:    $('#screen-auth'),
    menu:    $('#screen-menu'),
    game:    $('#screen-game'),
    over:    $('#screen-over')
  };

  // ------- State -------
  let state = null;
  let mapTopo = null;
  let audioCtx = null;
  let currentUser = null; // { id, username, email } or null

  // ------- Init -------
  async function init() {
    applyTheme();
    applySound();
    bindHeader();
    bindLanding();
    bindAuth();
    bindMenu();
    bindModal();
    bindSegs();
    bindMouseTrack();
    bindUserMenu();
    window.addEventListener('keydown', onKey);

    // Show setup banner if Supabase isn't configured
    if (!window.Cloud || !window.Cloud.configured) {
      $('#setup-banner').style.display = '';
    }

    // Restore session / wire auth change
    if (window.Cloud && window.Cloud.configured) {
      const profile = await window.Cloud.currentProfile();
      if (profile) {
        await enterLoggedIn(profile);
      } else {
        setScreen('landing');
      }
      window.Cloud.onAuthChange(async (event, session) => {
        if (event === 'SIGNED_OUT' || !session) {
          currentUser = null;
          reflectAuthChrome();
          setScreen('landing');
        } else if (event === 'SIGNED_IN') {
          const p = await window.Cloud.currentProfile();
          if (p) await enterLoggedIn(p);
        }
      });
    } else {
      // No cloud — land but CTAs fall back to local play
      setScreen('landing');
    }
  }

  async function enterLoggedIn(profile) {
    currentUser = profile;
    // Hydrate records from cloud
    try {
      const agg = await window.Cloud.myAggregate();
      const best = await window.Cloud.myBestPerMode();
      if (agg) {
        records.games = agg.games || 0;
        records.totalCorrect = agg.total_correct || 0;
        records.totalAsked = agg.total_asked || 0;
        records.longestStreak = agg.longest_streak || 0;
      }
      records.best = best || {};
      saveRecords();
    } catch (e) { console.warn('Hydrate failed', e); }

    reflectAuthChrome();
    renderMenuStats();
    setScreen('menu');
  }

  function reflectAuthChrome() {
    const show = !!currentUser;
    $$('.hide-when-logged-out').forEach(el => el.style.display = show ? '' : 'none');
    if (show) {
      const initials = (currentUser.username || 'A').slice(0, 1).toUpperCase();
      const adminBadge = currentUser.is_admin ? ' ' + adminBadgeHTML() : '';
      paintAvatar($('#user-avatar'),    currentUser, initials);
      paintAvatar($('#user-avatar-lg'), currentUser, initials);
      // Topbar chip — username only (chip is small)
      $('#user-name').textContent = currentUser.username;
      // User-menu header (under the chip): chunky badge next to the name
      $('#user-menu-name').innerHTML = `${escapeHTML(currentUser.username)}${adminBadge}`;
      $('#user-menu-email').textContent = currentUser.email || '';
      // "Welcome back, <name>" greeting on the menu screen
      $('#hello-name').innerHTML = `${escapeHTML(currentUser.username)}${adminBadge}`;
      // Reflect admin state on the body for any global styling hooks
      document.body.classList.toggle('is-admin', !!currentUser.is_admin);
    } else {
      document.body.classList.remove('is-admin');
    }
  }

  /* Paint an avatar element (a circle <span>): if the user has a
     profile picture, render it as a background image; otherwise show
     the initial. The admin marker is a SEPARATE badge element placed
     adjacent to the avatar — never drawn on top of it. */
  function paintAvatar(el, profile, initials) {
    if (!el) return;
    el.classList.toggle('has-image', !!profile?.avatar);
    el.classList.toggle('is-admin',  !!profile?.is_admin);
    if (profile?.avatar) {
      el.textContent = '';
      el.style.backgroundImage = `url(${profile.avatar})`;
    } else {
      el.textContent = initials || (profile?.username || 'A').slice(0, 1).toUpperCase();
      el.style.backgroundImage = '';
    }
    // Strip any previously-injected crown overlay from older versions.
    el.querySelectorAll('.admin-crown').forEach(n => n.remove());
  }

  /* HTML for a chunky standalone admin badge — used next to avatars
     where there's room (account modal, leaderboard rows). */
  function adminBadgeHTML() {
    return `<span class="admin-badge" title="Administrator">
      <svg viewBox="0 0 24 24" fill="none" width="13" height="13" aria-hidden="true">
        <path d="M12 2l8 3v6c0 5-3.5 9-8 11-4.5-2-8-6-8-11V5l8-3z"
              fill="currentColor" stroke="var(--outline-ink)" stroke-width="1.5" stroke-linejoin="round"/>
        <path d="M8.5 12.5l2.4 2.5 4.6-5" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <span>Admin</span>
    </span>`;
  }

  function bindMouseTrack() {
    document.addEventListener('mousemove', (e) => {
      $$('.mode-card').forEach(card => {
        const r = card.getBoundingClientRect();
        card.style.setProperty('--x', `${e.clientX - r.left}px`);
        card.style.setProperty('--y', `${e.clientY - r.top}px`);
      });
    });
  }

  function bindHeader() {
    $('#brand-link').addEventListener('click', () => {
      setScreen(currentUser ? 'menu' : 'landing');
    });
    $('#btn-theme').addEventListener('click', () => {
      settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
      saveSettings();
      applyTheme();
    });
    $('#btn-sound').addEventListener('click', () => {
      settings.sound = !settings.sound;
      saveSettings();
      applySound();
      toast(settings.sound ? 'Sound on' : 'Sound off');
    });
    $('#btn-stats').addEventListener('click', openStats);
    $('#btn-leaderboard').addEventListener('click', openLeaderboard);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', settings.theme);
    const moon = document.querySelector('.icon-moon');
    const sun = document.querySelector('.icon-sun');
    // Show the icon for the *next* theme (click to switch)
    moon.style.display = settings.theme === 'light' ? 'block' : 'none';
    sun.style.display  = settings.theme === 'light' ? 'none'  : 'block';
    // Update the browser chrome color
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', settings.theme === 'dark' ? '#2a2030' : '#fcd28b');
  }
  function applySound() {
    document.querySelector('.icon-sound-on').style.display = settings.sound ? 'block' : 'none';
    document.querySelector('.icon-sound-off').style.display = settings.sound ? 'none' : 'block';
  }

  function bindSegs() {
    const setupSeg = (id, key, parse) => {
      const seg = $(id);
      seg.querySelectorAll('.seg-btn').forEach(b => {
        b.classList.toggle('active', String(parse(b.dataset.value)) === String(settings[key]));
      });
      seg.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (!btn) return;
        seg.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        settings[key] = parse(btn.dataset.value);
        saveSettings();
      });
    };
    setupSeg('#seg-difficulty', 'difficulty', (v) => v);
    setupSeg('#seg-rounds', 'rounds', (v) => parseInt(v, 10));
  }

  function bindLanding() {
    $('#cta-signup').addEventListener('click', () => openAuth('signup'));
    $('#cta-signup-2').addEventListener('click', () => openAuth('signup'));
    $('#cta-login').addEventListener('click', () => openAuth('login'));
  }

  function bindAuth() {
    $('#auth-back').addEventListener('click', () => setScreen('landing'));
    $$('.auth-tab').forEach(tab => {
      tab.addEventListener('click', () => switchAuthTab(tab.dataset.tab));
    });
    $('#form-signup').addEventListener('submit', onSignup);
    $('#form-login').addEventListener('submit', onLogin);

    // Password generator
    const pwdInput = $('#su-password');
    $('#btn-pwd-generate').addEventListener('click', () => {
      const pwd = generatePassword(16);
      pwdInput.value = pwd;
      pwdInput.type = 'text';                 // briefly reveal so user can see/copy
      updatePwdToggleIcon(true);
      updateStrengthMeter(pwd);
      pwdInput.focus();
      pwdInput.select();
      // Try to copy to clipboard for convenience
      if (navigator.clipboard) {
        navigator.clipboard.writeText(pwd).then(
          () => toast('Strong password generated · copied to clipboard'),
          () => toast('Strong password generated')
        );
      } else {
        toast('Strong password generated');
      }
    });

    // Show/hide password
    $('#btn-pwd-toggle').addEventListener('click', () => {
      const show = pwdInput.type === 'password';
      pwdInput.type = show ? 'text' : 'password';
      updatePwdToggleIcon(show);
    });

    // Live strength meter
    pwdInput.addEventListener('input', () => updateStrengthMeter(pwdInput.value));
    updateStrengthMeter('');
  }

  function updatePwdToggleIcon(showing) {
    document.querySelector('.icon-eye').style.display     = showing ? 'none' : 'block';
    document.querySelector('.icon-eye-off').style.display = showing ? 'block' : 'none';
  }

  function generatePassword(len = 16) {
    const lower = 'abcdefghijkmnopqrstuvwxyz';   // no l
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';     // no I, O
    const digit = '23456789';                    // no 0, 1
    const sym   = '!@#$%^&*-_=+?';
    const all   = lower + upper + digit + sym;
    const rnd = (n) => {
      // crypto-grade randomness
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return buf[0] % n;
    };
    // Guarantee at least one of each class
    const out = [
      lower[rnd(lower.length)],
      upper[rnd(upper.length)],
      digit[rnd(digit.length)],
      sym[rnd(sym.length)]
    ];
    while (out.length < len) out.push(all[rnd(all.length)]);
    // Shuffle
    for (let i = out.length - 1; i > 0; i--) {
      const j = rnd(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out.join('');
  }

  function scorePassword(pwd) {
    if (!pwd) return { score: 0, label: 'Type a password' };
    let score = 0;
    if (pwd.length >= 8)  score++;
    if (pwd.length >= 12) score++;
    if (pwd.length >= 16) score++;
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter(rx => rx.test(pwd)).length;
    if (classes >= 2) score++;
    if (classes >= 3) score++;
    if (classes >= 4) score++;
    // Penalize common patterns
    if (/^(.)\1+$/.test(pwd)) score = 1;
    if (/^(?:123|abc|qwerty|password|letmein)/i.test(pwd)) score = Math.min(score, 1);
    // Clamp 0..4
    score = Math.max(0, Math.min(4, Math.floor(score * 4 / 6)));
    if (pwd.length < 6) score = Math.min(score, 1);
    const labels = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];
    return { score, label: labels[score] };
  }

  function updateStrengthMeter(pwd) {
    const { score, label } = scorePassword(pwd);
    const fill = $('#pwd-strength-fill');
    const lbl  = $('#pwd-strength-label');
    fill.className = 'pwd-strength-fill' + (score > 0 ? ` s-${score}` : '');
    lbl.className  = 'pwd-strength-label' + (score > 0 ? ` s-${score}` : '');
    lbl.textContent = pwd ? `Password strength: ${label}` : 'Type a password';
  }

  function openAuth(which) {
    if (!window.Cloud?.configured) {
      toast('Cloud not configured — configure Supabase in config.js to make accounts');
      // Still allow offline play as fallback
      setScreen('menu');
      renderMenuStats();
      return;
    }
    switchAuthTab(which || 'signup');
    setScreen('auth');
  }

  function switchAuthTab(which) {
    $$('.auth-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === which));
    $('#form-signup').style.display = which === 'signup' ? '' : 'none';
    $('#form-login').style.display = which === 'login' ? '' : 'none';
    $('#auth-error').classList.remove('show');
    $('#auth-error').textContent = '';
  }

  function showAuthError(msg) {
    const el = $('#auth-error');
    el.textContent = msg;
    el.classList.add('show');
  }

  async function onSignup(e) {
    e.preventDefault();
    const username = $('#su-username').value.trim();
    const email = $('#su-email').value.trim();
    const password = $('#su-password').value;
    if (!/^[a-zA-Z0-9_]{2,20}$/.test(username)) {
      return showAuthError('Username: 2–20 chars, letters, numbers or underscore.');
    }
    const btn = $('#btn-signup-submit');
    btn.disabled = true; btn.textContent = 'Creating...';
    try {
      const res = await window.Cloud.signUp({ email, password, username });
      if (res.session) {
        toast(`Welcome, ${username}!`);
        // auth change listener will move to menu
      } else {
        // email confirmation required
        showAuthError('Check your inbox to confirm your email — then log in. (Or disable email confirmation in the Supabase dashboard for instant play.)');
      }
    } catch (err) {
      showAuthError(err.message || 'Sign up failed');
    } finally {
      btn.disabled = false; btn.textContent = 'Create account & play';
    }
  }

  async function onLogin(e) {
    e.preventDefault();
    const email = $('#li-email').value.trim();
    const password = $('#li-password').value;
    const btn = $('#btn-login-submit');
    btn.disabled = true; btn.textContent = 'Logging in...';
    try {
      await window.Cloud.signIn({ email, password });
      toast('Welcome back!');
    } catch (err) {
      showAuthError(err.message || 'Log in failed');
    } finally {
      btn.disabled = false; btn.textContent = 'Log in';
    }
  }

  function bindUserMenu() {
    const chip = $('#user-chip');
    const menu = $('#user-menu');
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.classList.toggle('open');
    });
    document.addEventListener('click', (e) => {
      if (!menu.contains(e.target) && e.target !== chip) menu.classList.remove('open');
    });
    $('#menu-stats').addEventListener('click', () => { menu.classList.remove('open'); openAccount(); });
    $('#menu-leaderboard').addEventListener('click', () => { menu.classList.remove('open'); openLeaderboard(); });
    $('#menu-signout').addEventListener('click', () => { menu.classList.remove('open'); doSignOut(); });
  }

  async function doSignOut() {
    if (!confirm('Sign out of CorgiWorld? Your progress is saved.')) return;
    try {
      if (window.Cloud) await window.Cloud.signOut();
    } catch (e) { console.warn(e); }
    // Clear local records so next user on this device starts fresh
    Object.assign(records, { best: {}, games: 0, totalCorrect: 0, totalAsked: 0, longestStreak: 0 });
    saveRecords();
    currentUser = null;
    reflectAuthChrome();
    closeModal();
    setScreen('landing');
    toast('Signed out — see you soon!');
  }

  function bindMenu() {
    $$('.mode-card').forEach(card => {
      card.addEventListener('click', () => startGame(card.dataset.mode));
    });
    $('#btn-quit').addEventListener('click', quitGame);
    $('#btn-replay').addEventListener('click', () => startGame(state?.mode || 'capital-to-country'));
    $('#btn-home').addEventListener('click', goHome);
  }

  function bindModal() {
    $('#modal-close').addEventListener('click', closeModal);
    $('#modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modal-backdrop') closeModal();
    });
  }
  function closeModal() { $('#modal-backdrop').classList.remove('active'); }

  // -------- Account modal --------
  function openStats() { return openAccount(); } // back-compat alias

  async function openAccount() {
    $('#modal-title').textContent = 'Your account';
    const body = $('#modal-body');
    const acc = records.totalAsked
      ? Math.round(100 * records.totalCorrect / records.totalAsked) : 0;
    const initials = (currentUser?.username || 'A').slice(0, 1).toUpperCase();
    const memberSince = currentUser?.created_at
      ? new Date(currentUser.created_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
      : '—';

    const modeRows = Object.keys(MODES).map(mode => {
      const best = records.best[mode] || 0;
      return `<div class="acc-mode-row">
        <span class="acc-mode-name">${MODES[mode].label}</span>
        <span class="acc-mode-best">${best}</span>
      </div>`;
    }).join('');

    body.innerHTML = `
      <div class="account">
        <div class="acc-header">
          <div class="acc-avatar-stack">
            <button class="avatar avatar-xl avatar-editable" id="acc-avatar" type="button" title="Change profile picture" aria-label="Change profile picture">${escapeHTML(initials)}<span class="avatar-edit-overlay">
              <svg viewBox="0 0 24 24" fill="none" width="18" height="18"><path d="M4 7h3l2-3h6l2 3h3a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><circle cx="12" cy="13" r="4" stroke="currentColor" stroke-width="2"/></svg>
            </span></button>
            ${currentUser?.is_admin ? adminBadgeHTML() : ''}
          </div>
          <input type="file" id="acc-avatar-file" accept="image/*" style="display:none" />
          <div class="acc-id">
            <div class="acc-name-row">
              <h3 class="acc-name" id="acc-name">${escapeHTML(currentUser?.username || 'player')}</h3>
              <button class="acc-edit" id="acc-edit-name" title="Change username" aria-label="Edit username">
                <svg viewBox="0 0 24 24" fill="none" width="14" height="14"><path d="M4 20h4l10-10-4-4L4 16v4z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M14 6l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
              </button>
            </div>
            <div class="acc-email">${escapeHTML(currentUser?.email || '')}</div>
            <div class="acc-since">Member since ${escapeHTML(memberSince)}</div>
          </div>
        </div>

        <div class="acc-section-title">Profile picture</div>
        <div class="acc-pfp-row">
          <button class="btn btn-ghost" id="acc-change-pfp" type="button">
            <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M4 7h3l2-3h6l2 3h3a2 2 0 012 2v9a2 2 0 01-2 2H4a2 2 0 01-2-2V9a2 2 0 012-2z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="13" r="4" stroke="currentColor" stroke-width="1.8"/></svg>
            Change picture
          </button>
          <button class="btn btn-ghost acc-pfp-remove" id="acc-remove-pfp" type="button" ${currentUser?.avatar ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
            Remove
          </button>
          <span class="acc-pfp-hint">Square crop, ~256×256 · saved to your account</span>
        </div>

        <div class="acc-stats">
          <div class="acc-stat">
            <div class="acc-stat-value">${records.games}</div>
            <div class="acc-stat-label">Games</div>
          </div>
          <div class="acc-stat">
            <div class="acc-stat-value">${acc}%</div>
            <div class="acc-stat-label">Accuracy</div>
          </div>
          <div class="acc-stat">
            <div class="acc-stat-value">${records.longestStreak}🔥</div>
            <div class="acc-stat-label">Best streak</div>
          </div>
          <div class="acc-stat">
            <div class="acc-stat-value">${records.totalCorrect}</div>
            <div class="acc-stat-label">Correct answers</div>
          </div>
        </div>

        <div class="acc-section-title">Best score per mode</div>
        <div class="acc-mode-table">${modeRows}</div>

        <div class="acc-rank-callout" id="acc-rank-callout"></div>

        <div class="acc-actions">
          <button class="btn btn-ghost" id="acc-view-lb">
            <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 01-10 0V4z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
            View leaderboard
          </button>
          <button class="btn btn-danger" id="acc-signout">
            <svg viewBox="0 0 24 24" fill="none" width="16" height="16"><path d="M15 12H3m0 0l4-4m-4 4l4 4M9 4h9a2 2 0 012 2v12a2 2 0 01-2 2h-9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Sign out
          </button>
        </div>
      </div>
    `;
    $('#modal-backdrop').classList.add('active');

    // Paint the avatar (image or initials, with admin crown if admin)
    paintAvatar($('#acc-avatar'), currentUser, initials);

    // Wire interactive controls
    $('#acc-edit-name').addEventListener('click', editUsernameInline);
    const triggerFile = () => $('#acc-avatar-file').click();
    $('#acc-avatar').addEventListener('click', triggerFile);
    $('#acc-change-pfp').addEventListener('click', triggerFile);
    $('#acc-avatar-file').addEventListener('change', onAvatarPicked);
    $('#acc-remove-pfp').addEventListener('click', onAvatarRemove);
    $('#acc-view-lb').addEventListener('click', () => { closeModal(); setTimeout(openLeaderboard, 200); });
    $('#acc-signout').addEventListener('click', doSignOut);

    // Lazy-load my world rank
    if (window.Cloud?.configured && currentUser) {
      try {
        const rank = await window.Cloud.myRank('all');
        if (rank && rank.rank) {
          const callout = $('#acc-rank-callout');
          if (callout) {
            const medal = rank.rank === 1 ? '🥇' : rank.rank === 2 ? '🥈' : rank.rank === 3 ? '🥉' : '🌍';
            callout.innerHTML = `
              <span class="acc-rank-medal">${medal}</span>
              <span class="acc-rank-text">
                You're ranked <strong>#${rank.rank}</strong> in the world
                <span class="acc-rank-meta">out of ${rank.total} players · best run ${rank.myBest}</span>
              </span>
            `;
            callout.classList.add('show');
          }
        }
      } catch (e) { /* silent */ }
    }
  }

  /* Read the picked image, downscale + compress it in a canvas, and
     send it to Supabase. We aim for ~256×256 JPEG @ 0.85 — well below
     the 200000-char DB cap. The whole thing happens client-side, so
     no upload-bandwidth surprise and no Storage bucket required. */
  async function onAvatarPicked(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('That file isn\'t an image.');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      toast('Image is too big — pick something under 8MB.');
      return;
    }
    try {
      const dataUrl = await resizeImageToDataUrl(file, 256, 0.85);
      // Optimistic update: paint locally first
      const initials = (currentUser?.username || 'A').slice(0, 1).toUpperCase();
      const optimistic = { ...currentUser, avatar: dataUrl };
      paintAvatar($('#acc-avatar'),    optimistic, initials);
      paintAvatar($('#user-avatar'),   optimistic, initials);
      paintAvatar($('#user-avatar-lg'),optimistic, initials);

      await window.Cloud.updateAvatar(dataUrl);
      currentUser.avatar = dataUrl;
      toast('Profile picture updated');
      // Re-enable the Remove button now that we have a picture
      const rm = $('#acc-remove-pfp');
      if (rm) rm.disabled = false;
    } catch (err) {
      console.error('Avatar upload failed', err);
      reportAvatarError(err);
      // Revert paint
      const initials = (currentUser?.username || 'A').slice(0,1).toUpperCase();
      paintAvatar($('#acc-avatar'),    currentUser, initials);
      paintAvatar($('#user-avatar'),   currentUser, initials);
      paintAvatar($('#user-avatar-lg'),currentUser, initials);
    } finally {
      // Clear input so picking the same file again still fires change
      e.target.value = '';
    }
  }

  async function onAvatarRemove() {
    if (!currentUser?.avatar) return;
    if (!confirm('Remove your profile picture?')) return;
    const initials = (currentUser?.username || 'A').slice(0, 1).toUpperCase();
    // Optimistic
    const optimistic = { ...currentUser, avatar: null };
    paintAvatar($('#acc-avatar'),    optimistic, initials);
    paintAvatar($('#user-avatar'),   optimistic, initials);
    paintAvatar($('#user-avatar-lg'),optimistic, initials);
    try {
      await window.Cloud.updateAvatar(null);
      currentUser.avatar = null;
      toast('Profile picture removed');
      const rm = $('#acc-remove-pfp');
      if (rm) rm.disabled = true;
    } catch (err) {
      console.error('Avatar remove failed', err);
      reportAvatarError(err);
      paintAvatar($('#acc-avatar'),    currentUser, initials);
      paintAvatar($('#user-avatar'),   currentUser, initials);
      paintAvatar($('#user-avatar-lg'),currentUser, initials);
    }
  }

  /* Translate Supabase errors during avatar updates into clear UI hints */
  function reportAvatarError(err) {
    const msg  = (err?.message || '').toLowerCase();
    const code = err?.code || '';
    // Missing column: PostgREST returns code 42703 ("column ... does not exist")
    if (code === '42703' || (msg.includes('column') && msg.includes('does not exist')) || msg.includes('avatar')) {
      toast('The "avatar" column doesn\'t exist yet. Re-run schema.sql in Supabase SQL editor, then try again.');
      return;
    }
    if (code === '42501' || msg.includes('row-level security') || msg.includes('permission denied')) {
      toast('RLS is blocking the update. Re-run schema.sql to refresh policies.');
      return;
    }
    if (code === '23514' || msg.includes('check constraint') || msg.includes('avatar_size')) {
      toast('That image is too large after compression. Try a smaller one.');
      return;
    }
    toast(err?.message || 'Couldn\'t update profile picture.');
  }

  function resizeImageToDataUrl(file, max, quality) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          // Square center-crop
          const side = Math.min(img.width, img.height);
          const sx = (img.width  - side) / 2;
          const sy = (img.height - side) / 2;
          const canvas = document.createElement('canvas');
          canvas.width = max; canvas.height = max;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, max, max);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          URL.revokeObjectURL(url);
          resolve(dataUrl);
        } catch (err) { URL.revokeObjectURL(url); reject(err); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read image')); };
      img.src = url;
    });
  }

  async function editUsernameInline() {
    const current = currentUser?.username || '';
    const next = prompt('New username (2–20 characters, letters/numbers/underscore):', current);
    if (next == null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === current) return;
    try {
      await window.Cloud.updateUsername(trimmed);
      currentUser.username = trimmed;
      reflectAuthChrome();
      $('#acc-name').textContent = trimmed;
      toast('Username updated');
    } catch (err) {
      toast(err.message || 'Could not update username');
    }
  }

  async function openLeaderboard() {
    $('#modal-title').textContent = 'World leaderboard';
    const body = $('#modal-body');
    const tabs = [
      { key: 'all', label: 'All' },
      ...Object.entries(MODES).map(([k, v]) => ({ key: k, label: v.short || v.label }))
    ];
    body.innerHTML = `
      <div class="leaderboard">
        <div class="lb-tabs" id="lb-tabs">
          ${tabs.map((t,i) => `<button class="lb-tab${i===0?' active':''}" data-mode="${t.key}">${t.label}</button>`).join('')}
        </div>
        <div id="lb-list" class="lb-list loading"><div class="spinner"></div></div>
        <div id="lb-yours" class="lb-yours" style="display:none"></div>
      </div>
    `;
    $('#modal-backdrop').classList.add('active');

    const meName = currentUser?.username;
    const meId   = currentUser?.id;

    const fmtDate = (s) => {
      if (!s) return '';
      const d = new Date(s);
      const now = Date.now();
      const diff = (now - d.getTime()) / 1000;
      if (diff < 60)         return 'just now';
      if (diff < 3600)       return `${Math.floor(diff/60)}m ago`;
      if (diff < 86400)      return `${Math.floor(diff/3600)}h ago`;
      if (diff < 86400 * 7)  return `${Math.floor(diff/86400)}d ago`;
      return d.toLocaleDateString();
    };
    // Top-3 ranks get a medal pill on their rank circle
    const medalRank = (rank) => rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : rank;

    const load = async (mode) => {
      const list = $('#lb-list');
      const yours = $('#lb-yours');
      yours.style.display = 'none';
      list.className = 'lb-list loading';
      list.innerHTML = '<div class="spinner"></div>';

      if (!window.Cloud?.configured) {
        list.className = 'lb-list';
        list.innerHTML = '<div class="empty">Leaderboard needs cloud setup. Paste your Supabase anon key in <code>config.js</code> and reload.</div>';
        return;
      }
      const modeArg = mode === 'all' ? null : mode;
      let rows;
      try {
        rows = await window.Cloud.leaderboard(modeArg, 50);
      } catch (e) {
        list.className = 'lb-list';
        list.innerHTML = `<div class="empty lb-error">
          <div style="font-size:24px;margin-bottom:6px">⚠️</div>
          <div>Couldn't load the leaderboard.</div>
          <div style="margin-top:6px;font-size:12px;color:var(--ink-dim);font-family:ui-monospace,monospace;word-break:break-word">${escapeHTML(e?.message || 'Unknown error')}</div>
          <div style="margin-top:10px;font-size:12px">Most often this means the SQL schema hasn't been run yet, or the <code>scores</code> table is missing its public-select RLS policy. Check the Supabase dashboard → SQL Editor and re-run <code>schema.sql</code>.</div>
        </div>`;
        return;
      }
      list.className = 'lb-list';
      if (!rows.length) {
        list.innerHTML = '<div class="empty">No scores yet. Be the first to play this mode!</div>';
        return;
      }
      // Render every rank (1, 2, 3, …) as a uniform row card.
      // Top-3 get a special tinted rank circle (gold / silver / bronze).
      list.innerHTML = rows.map((r, i) => {
        const rank = i + 1;
        const isMe = (r.userId && r.userId === meId) || r.username === meName;
        const acc = r.asked ? Math.round(100 * r.correct / r.asked) : null;
        const rankCls = rank <= 3 ? ` lb-row-top${rank}` : '';
        const avatarBg = r.avatar
          ? `style="background-image:url(${escapeHTML(r.avatar)})" `
          : '';
        const avatarCls = `avatar lb-avatar${r.avatar ? ' has-image' : ''}${r.isAdmin ? ' is-admin' : ''}`;
        const initial = escapeHTML((r.username || 'A').slice(0,1).toUpperCase());
        const adminBadge = r.isAdmin ? adminBadgeHTML() : '';
        return `
          <div class="lb-row${isMe ? ' me' : ''}${rankCls}">
            <div class="lb-rank">${rank <= 3 ? medalRank(rank) : rank}</div>
            <div class="${avatarCls}" ${avatarBg}>${r.avatar ? '' : initial}</div>
            ${adminBadge}
            <div class="lb-meta">
              <div class="lb-name">${escapeHTML(r.username)}${isMe ? ' <span class="lb-tag">you</span>' : ''}</div>
              <div class="lb-sub">
                ${MODES[r.mode] ? escapeHTML(MODES[r.mode].short || MODES[r.mode].label) : escapeHTML(r.mode)}
                ${acc != null ? ` · ${acc}% acc` : ''}
                ${r.bestStreak ? ` · ${r.bestStreak}🔥` : ''}
                · ${escapeHTML(fmtDate(r.createdAt))}
              </div>
            </div>
            <div class="lb-score">${r.score}</div>
          </div>
        `;
      }).join('');

      // If you're not in the top 25, show a "Your rank" footer
      const youInList = rows.some(r => (r.userId && r.userId === meId) || r.username === meName);
      if (!youInList && currentUser) {
        try {
          const r = await window.Cloud.myRank(modeArg);
          if (r && r.rank) {
            yours.style.display = '';
            yours.innerHTML = `
              <div class="lb-row me lb-yours-row">
                <div class="lb-rank">#${r.rank}</div>
                <div class="avatar lb-avatar">${escapeHTML((meName || 'A').slice(0,1).toUpperCase())}</div>
                <div class="lb-meta">
                  <div class="lb-name">${escapeHTML(meName || 'you')} <span class="lb-tag">you</span></div>
                  <div class="lb-sub">Out of ${r.total} players · keep grinding</div>
                </div>
                <div class="lb-score">${r.myBest}</div>
              </div>
            `;
          }
        } catch {}
      }
    };

    $('#lb-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.lb-tab');
      if (!btn) return;
      $$('#lb-tabs .lb-tab').forEach(t => t.classList.remove('active'));
      btn.classList.add('active');
      load(btn.dataset.mode);
    });
    load('all');
  }

  function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    }[c]));
  }

  function renderMenuStats() {
    const bestOverall = Math.max(0, ...Object.values(records.best));
    $('#stat-best').textContent = bestOverall;
    $('#stat-games').textContent = records.games;
    $('#stat-streak').textContent = records.longestStreak;
    $('#stat-accuracy').textContent = records.totalAsked
      ? Math.round(100 * records.totalCorrect / records.totalAsked) + '%'
      : '—';
  }

  // ------- Pool & selection -------
  function pool() {
    if (settings.difficulty === 'all') return COUNTRIES.slice();
    return COUNTRIES.filter(c => c.difficulty === settings.difficulty);
  }
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

  // ------- Game lifecycle -------
  async function startGame(mode) {
    const p = pool();
    if (p.length < 5) { toast('Not enough countries at this difficulty'); return; }
    const isTimed = MODES[mode].timed;
    const totalRounds = isTimed ? Infinity : settings.rounds;

    state = {
      mode, isTimed,
      rounds: [], currentIndex: 0,
      score: 0, streak: 0, bestStreak: 0,
      correct: 0, asked: 0,
      answered: false, startedAt: Date.now(),
      timerId: null, timeLeft: isTimed ? 60 : 0,
      totalRounds, recentIds: []
    };

    if (mode === 'map' || mode === 'timed') await ensureMap();

    setScreen('game');
    $('#feedback').innerHTML = '';
    $('#feedback').className = 'feedback';
    $('#hud-timer-chip').style.display = isTimed ? '' : 'none';
    $('#hud-round-chip').style.display = isTimed ? 'none' : '';
    $('#hud-timer-chip').classList.remove('low');
    $('#hud-streak-chip').classList.remove('active');
    $('#progress-fill').style.width = '0%';
    const saveStatus = $('#over-save-status');
    if (saveStatus) { saveStatus.className = 'save-status'; saveStatus.innerHTML = ''; }
    updateHUD();

    if (isTimed) startTimer();
    nextRound();
  }

  function quitGame() {
    if (!state) { goHome(); return; }
    stopTimer();
    goHome();
  }
  function goHome() {
    state = null;
    setScreen(currentUser ? 'menu' : 'landing');
    renderMenuStats();
  }
  function setScreen(name) {
    Object.entries(screens).forEach(([n, el]) => el.classList.toggle('active', n === name));
  }

  function startTimer() {
    state.timerId = setInterval(() => {
      state.timeLeft--;
      $('#hud-timer').textContent = state.timeLeft;
      $('#hud-timer-chip').classList.toggle('low', state.timeLeft <= 10);
      if (state.timeLeft <= 0) { stopTimer(); endGame(); }
    }, 1000);
  }
  function stopTimer() {
    if (state?.timerId) { clearInterval(state.timerId); state.timerId = null; }
  }

  function nextRound() {
    if (!state) return;
    if (!state.isTimed && state.currentIndex >= state.totalRounds) { endGame(); return; }
    state.answered = false;

    let subMode = state.mode;
    if (subMode === 'timed') {
      subMode = pick(['capital-to-country', 'country-to-capital', 'flag']);
    }

    const p = pool();
    const avoid = new Set(state.recentIds.slice(-Math.min(12, Math.floor(p.length / 2))));
    const available = p.filter(c => !avoid.has(c.iso2));
    const target = pick(available.length ? available : p);
    state.recentIds.push(target.iso2);

    const round = { target, subMode, startedAt: Date.now() };
    if (subMode === 'map') {
      round.type = 'map';
    } else {
      const distractors = shuffle(p.filter(c => c.iso2 !== target.iso2)).slice(0, 3);
      round.options = shuffle([target, ...distractors]);
      round.type = 'choice';
    }
    state.rounds.push(round);
    renderRound(round);
    updateHUD();
  }

  function renderRound(round) {
    const area = $('#question-area');
    area.innerHTML = '';
    if (round.type === 'choice') renderChoiceRound(round, area);
    else if (round.type === 'map') renderMapRound(round, area);
  }

  function renderChoiceRound(round, area) {
    const { target, subMode, options } = round;
    const card = document.createElement('div');
    card.className = 'prompt-card';
    if (subMode === 'capital-to-country') {
      card.innerHTML = `<div class="prompt-kicker">Which country has this capital?</div>
        <h2 class="prompt-main">${target.capital}</h2>`;
    } else if (subMode === 'country-to-capital') {
      card.innerHTML = `<div class="prompt-kicker">What is the capital of</div>
        <h2 class="prompt-main">${target.name}?</h2>`;
    } else if (subMode === 'flag') {
      // Use a real flag image instead of emoji — flag emojis don't render
      // on Windows / older Android / many Linux fonts (they fall back to
      // the regional-indicator letters, e.g. "VN"). flagcdn.com is a free
      // CDN and the URL is just /<wide>/<iso2-lowercase>.png
      const iso = String(target.iso2 || '').toLowerCase();
      card.innerHTML = `<div class="prompt-kicker">Which country flies this flag?</div>
        <div class="prompt-flag prompt-flag-img">
          <img src="https://flagcdn.com/w640/${iso}.png"
               srcset="https://flagcdn.com/w320/${iso}.png 1x, https://flagcdn.com/w640/${iso}.png 2x"
               alt="" loading="eager" />
        </div>`;
    }
    area.appendChild(card);

    const opts = document.createElement('div');
    opts.className = 'options';
    const keys = ['A', 'B', 'C', 'D'];
    options.forEach((opt, i) => {
      const btn = document.createElement('button');
      btn.className = 'option';
      btn.dataset.iso2 = opt.iso2;
      const label = (subMode === 'country-to-capital') ? opt.capital : opt.name;
      btn.innerHTML = `<span class="opt-key">${keys[i]}</span><span class="opt-label">${label}</span>`;
      btn.addEventListener('click', () => handleChoice(btn, opt, round, subMode));
      opts.appendChild(btn);
    });
    area.appendChild(opts);
  }

  function renderMapRound(round, area) {
    const { target } = round;
    const prompt = document.createElement('div');
    prompt.className = 'map-prompt';
    prompt.innerHTML = `<span class="kicker">Find on the map:</span>
      <span class="target">${target.name}</span>`;
    area.appendChild(prompt);
    const wrap = document.createElement('div');
    wrap.className = 'map-wrap';
    area.appendChild(wrap);
    renderMap(wrap, (clickedNum, node) => handleMapClick(clickedNum, node, round));
  }

  function handleChoice(btn, opt, round, subMode) {
    if (state.answered) return;
    state.answered = true;
    const elapsed = (Date.now() - round.startedAt) / 1000;
    const correct = opt.iso2 === round.target.iso2;
    const allOpts = Array.from(btn.parentElement.children);
    allOpts.forEach(o => o.disabled = true);
    if (correct) {
      btn.classList.add('correct');
      allOpts.filter(o => o !== btn).forEach(o => o.classList.add('dimmed'));
      registerCorrect(elapsed);
    } else {
      btn.classList.add('wrong');
      const winner = allOpts.find(o => o.dataset.iso2 === round.target.iso2);
      if (winner) winner.classList.add('correct');
      allOpts.filter(o => o !== btn && o !== winner).forEach(o => o.classList.add('dimmed'));
      registerWrong(round.target, subMode);
    }
    scheduleNext();
  }

  function handleMapClick(clickedNum, node, round) {
    if (state.answered) return;
    state.answered = true;
    const correct = clickedNum === round.target.num;
    const elapsed = (Date.now() - round.startedAt) / 1000;
    $$('.map-wrap .country').forEach(c => c.style.pointerEvents = 'none');
    const targetNode = document.querySelector(`.map-wrap .country[data-num="${round.target.num}"]`);
    if (correct) {
      node.classList.add('correct');
      registerCorrect(elapsed);
    } else {
      node.classList.add('wrong');
      if (targetNode) targetNode.classList.add('answer-shown');
      registerWrong(round.target, 'map');
    }
    scheduleNext();
  }

  function registerCorrect(elapsedSeconds) {
    state.correct++;
    state.asked++;
    state.streak++;
    state.bestStreak = Math.max(state.bestStreak, state.streak);
    const speedBonus = Math.max(0, Math.round(50 - elapsedSeconds * 8));
    const streakBonus = Math.min(state.streak, 10) * 5;
    const points = 100 + speedBonus + streakBonus;
    state.score += points;
    beep(880, 0.12, 'sine', 0.08);
    showFeedback(`+${points} · ${elapsedSeconds.toFixed(1)}s${state.streak >= 3 ? ` · ${state.streak}🔥` : ''}`, true);
    if (state.streak === 5 || state.streak === 10 || state.streak === 20) {
      fireConfetti();
    }
    updateHUD();
  }

  function registerWrong(target, subMode) {
    state.asked++;
    state.streak = 0;
    beep(180, 0.18, 'square', 0.06);
    let hint;
    if (subMode === 'country-to-capital') hint = `The capital of ${target.name} is ${target.capital}.`;
    else if (subMode === 'capital-to-country') hint = `${target.capital} is the capital of ${target.name}.`;
    else if (subMode === 'flag') hint = `That's the flag of ${target.name}.`;
    else hint = `That was ${target.name} · ${target.capital} · ${target.continent}`;
    showFeedback(hint, false);
    updateHUD();
  }

  function scheduleNext() {
    setTimeout(() => {
      if (!state) return;
      state.currentIndex++;
      $('#feedback').innerHTML = '';
      $('#feedback').className = 'feedback';
      nextRound();
    }, 1200);
  }

  function showFeedback(text, positive) {
    const el = $('#feedback');
    el.className = 'feedback show ' + (positive ? 'feedback-positive' : 'feedback-negative');
    el.textContent = text;
  }

  function updateHUD() {
    $('#hud-score').textContent = state.score;
    $('#hud-streak').textContent = state.streak;
    $('#hud-streak-chip').classList.toggle('active', state.streak >= 3);
    if (!state.isTimed) {
      $('#hud-round').textContent = Math.min(state.currentIndex + 1, state.totalRounds);
      $('#hud-total').textContent = state.totalRounds;
      const pct = state.totalRounds === Infinity ? 0 :
        100 * Math.min(state.currentIndex, state.totalRounds) / state.totalRounds;
      $('#progress-fill').style.width = pct + '%';
    } else {
      $('#hud-timer').textContent = state.timeLeft;
      $('#progress-fill').style.width = (100 * (60 - state.timeLeft) / 60) + '%';
    }
  }

  async function endGame() {
    if (!state) return;
    stopTimer();
    const mode = state.mode;

    // Update local aggregate
    records.games++;
    records.totalCorrect += state.correct;
    records.totalAsked += state.asked;
    records.longestStreak = Math.max(records.longestStreak, state.bestStreak);
    const prevBest = records.best[mode] || 0;
    const newBest = state.score > prevBest;
    if (newBest) records.best[mode] = state.score;
    saveRecords();

    // Cloud save: don't block the UI but DO surface the outcome.
    // We fire the request now and update the over-card status when it
    // resolves so the user always knows whether their score persisted.
    let savePromise = null;
    if (currentUser && window.Cloud) {
      savePromise = window.Cloud.saveScore({
        mode, difficulty: settings.difficulty,
        score: state.score,
        correct: state.correct, asked: state.asked,
        bestStreak: state.bestStreak
      });
    }

    $('#over-score').textContent = state.score;
    $('#over-correct').textContent = `${state.correct}/${state.asked}`;
    $('#over-streak').textContent = state.bestStreak;
    const acc = state.asked ? Math.round(100 * state.correct / state.asked) : 0;
    $('#over-accuracy').textContent = acc + '%';
    const best = records.best[mode] || 0;
    $('#over-best').textContent = newBest
      ? `🏆 New personal best! (previous: ${prevBest})`
      : `Best in ${MODES[mode].label}: ${best}`;

    let emblem = '🎯', title = 'Good run!', sub = `You scored ${state.score} points.`;
    if (acc === 100 && state.asked >= 5) { emblem = '🏆'; title = 'Flawless victory!'; sub = 'Every single answer correct.'; }
    else if (acc >= 80) { emblem = '🌟'; title = 'Impressive!'; sub = 'You clearly know your geography.'; }
    else if (acc >= 50) { emblem = '🎯'; title = 'Solid effort'; sub = 'A little more practice and you\'ll be unstoppable.'; }
    else { emblem = '🧭'; title = 'Keep exploring'; sub = 'The world is big — try again?'; }
    $('#over-emblem').textContent = emblem;
    $('#over-title').textContent = title;
    $('#over-sub').textContent = sub;
    if (newBest && state.asked > 0) {
      fireConfetti(60);
    }

    setScreen('over');

    // Drive the cloud-save status chip
    const statusEl = $('#over-save-status');
    if (statusEl) {
      if (!currentUser) {
        statusEl.className = 'save-status save-status-local';
        statusEl.innerHTML = '💾 Saved on this device · sign in to sync to leaderboard';
      } else if (!savePromise) {
        statusEl.className = 'save-status save-status-local';
        statusEl.innerHTML = '💾 Saved on this device';
      } else {
        statusEl.className = 'save-status save-status-pending';
        statusEl.innerHTML = '<span class="save-spinner"></span> Saving to your account…';
        const payload = { mode, difficulty: settings.difficulty,
                          score: state.score, correct: state.correct,
                          asked: state.asked, bestStreak: state.bestStreak };
        savePromise.then((res) => {
          if (res && res.ok) {
            statusEl.className = 'save-status save-status-ok';
            statusEl.innerHTML = '✅ Score saved to your account';
          } else {
            renderSaveFailure(statusEl, payload, res?.error);
          }
        }).catch((err) => renderSaveFailure(statusEl, payload, err));
      }
    }
  }

  function renderSaveFailure(statusEl, payload, err) {
    const msg = err?.message || err?.hint || err?.details || 'Network error';
    const code = err?.code ? ` (${err.code})` : '';
    statusEl.className = 'save-status save-status-error';
    statusEl.innerHTML = `
      <div class="save-error-body">
        <div class="save-error-line">⚠️ Couldn't save to your account.</div>
        <div class="save-error-detail">${escapeHTML(msg)}${escapeHTML(code)}</div>
        <div class="save-error-hint">${diagnoseSaveError(err)}</div>
      </div>
      <button class="save-retry" id="save-retry-btn">Retry</button>
    `;
    console.error('[saveScore failed]', err, 'payload:', payload);
    const btn = $('#save-retry-btn');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      statusEl.className = 'save-status save-status-pending';
      statusEl.innerHTML = '<span class="save-spinner"></span> Retrying…';
      const res = await window.Cloud.saveScore(payload);
      if (res && res.ok) {
        statusEl.className = 'save-status save-status-ok';
        statusEl.innerHTML = '✅ Score saved to your account';
      } else {
        renderSaveFailure(statusEl, payload, res?.error);
      }
    });
  }

  /* Translate common Supabase errors into actionable hints */
  function diagnoseSaveError(err) {
    if (!err) return 'Check your internet connection and try again.';
    const msg = (err.message || '').toLowerCase();
    const code = err.code || '';
    if (code === '42501' || msg.includes('row-level security') || msg.includes('permission denied')) {
      return 'RLS is blocking the insert. Run schema.sql in your Supabase SQL editor — it sets up the "users insert own scores" policy.';
    }
    if (code === '23503' || msg.includes('foreign key')) {
      return 'Foreign-key error — your auth user has no profile row yet. Sign out and back in to fix.';
    }
    if (code === '23505' || msg.includes('duplicate')) {
      return 'Duplicate row — already saved.';
    }
    if (code === 'PGRST301' || msg.includes('jwt')) {
      return 'Your session expired. Sign out and back in.';
    }
    if (msg.includes('failed to fetch') || msg.includes('network')) {
      return 'Network issue — check your connection. Your run is still saved on this device.';
    }
    if (msg.includes('relation') && msg.includes('does not exist')) {
      return 'The "scores" or "profiles" table doesn\'t exist. Run schema.sql in your Supabase SQL editor.';
    }
    return 'Check the browser console for full details.';
  }

  // ------- Map (D3) -------
  async function ensureMap() {
    if (mapTopo) return mapTopo;
    try {
      const res = await fetch(MAP_URL);
      mapTopo = await res.json();
      return mapTopo;
    } catch { toast("Couldn't load map data"); return null; }
  }

  function renderMap(container, onClick) {
    container.innerHTML = '<div class="loading"><div class="spinner"></div></div>';
    ensureMap().then(topo => {
      if (!topo || !container.isConnected) return;
      container.innerHTML = '';
      const width = container.clientWidth;
      const height = container.clientHeight;
      const svg = d3.select(container).append('svg')
        .attr('viewBox', `0 0 ${width} ${height}`)
        .attr('preserveAspectRatio', 'xMidYMid meet');
      const feats = topojson.feature(topo, topo.objects.countries);
      const projection = d3.geoNaturalEarth1().fitSize([width, height], feats);
      const path = d3.geoPath(projection);
      svg.append('g').selectAll('path')
        .data(feats.features)
        .join('path')
        .attr('class', 'country')
        .attr('d', path)
        .attr('data-num', d => String(d.id).padStart(3, '0'))
        .on('click', function(_, d) {
          onClick(String(d.id).padStart(3, '0'), this);
        });
    });
  }

  // ------- Sound -------
  function beep(freq, duration, type = 'sine', gain = 0.08) {
    if (!settings.sound) return;
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      g.gain.value = 0;
      g.gain.linearRampToValueAtTime(gain, audioCtx.currentTime + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
      osc.connect(g).connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + duration + 0.02);
    } catch {}
  }

  // ------- Confetti -------
  const CONFETTI_COLORS = ['#a8d5e8', '#9bd1c6', '#f9e7a8', '#fbc9a7', '#f8a59b', '#cfc2ef', '#ffd98a'];
  function fireConfetti(count = 36) {
    const host = $('#confetti');
    for (let i = 0; i < count; i++) {
      const el = document.createElement('div');
      el.className = 'confetti-piece';
      el.style.left = Math.random() * 100 + 'vw';
      el.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
      el.style.animationDelay = (Math.random() * 0.3) + 's';
      el.style.animationDuration = (1.6 + Math.random() * 1.2) + 's';
      el.style.transform = `rotate(${Math.random()*360}deg)`;
      host.appendChild(el);
      requestAnimationFrame(() => el.classList.add('go'));
      setTimeout(() => el.remove(), 3200);
    }
  }

  // ------- Toast -------
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  // ------- Keyboard -------
  function onKey(e) {
    if (!screens.game.classList.contains('active')) {
      if (e.key === 'Escape' && $('#modal-backdrop').classList.contains('active')) closeModal();
      return;
    }
    if (state?.answered) return;
    const keyMap = { '1':0,'2':1,'3':2,'4':3,'a':0,'A':0,'b':1,'B':1,'c':2,'C':2,'d':3,'D':3 };
    if (keyMap[e.key] !== undefined) {
      const opts = $$('.option');
      const target = opts[keyMap[e.key]];
      if (target) target.click();
    }
    if (e.key === 'Escape') quitGame();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
