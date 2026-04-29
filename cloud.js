/* Atlas — Supabase cloud layer
   Thin wrapper around supabase-js with the auth + data helpers
   the game needs. Falls back gracefully if not configured. */

(() => {
  const cfg = window.ATLAS_CONFIG || {};
  const configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
  let client = null;

  if (configured && window.supabase && window.supabase.createClient) {
    client = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
    });
  }

  const Cloud = {
    configured,
    client,

    async currentUser() {
      if (!client) return null;
      const { data } = await client.auth.getUser();
      return data?.user || null;
    },

    async currentProfile() {
      const user = await this.currentUser();
      if (!user) return null;
      const { data } = await client.from('profiles').select('*').eq('id', user.id).maybeSingle();
      if (data) return { ...data, email: user.email };
      return { id: user.id, username: user.email?.split('@')[0] || 'player', email: user.email };
    },

    async signUp({ email, password, username }) {
      if (!client) throw new Error('Cloud not configured');
      // Check username availability first
      const { data: existing } = await client.from('profiles').select('id').eq('username', username).maybeSingle();
      if (existing) throw new Error('That username is taken');

      const { data, error } = await client.auth.signUp({
        email, password,
        options: { data: { username } }
      });
      if (error) throw error;
      // If email confirmation is disabled, session will exist; create profile now.
      if (data.session && data.user) {
        const { error: pErr } = await client.from('profiles').insert({ id: data.user.id, username });
        if (pErr && pErr.code !== '23505') throw pErr;
      }
      return data;
    },

    async signIn({ email, password }) {
      if (!client) throw new Error('Cloud not configured');
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw error;
      // Ensure profile exists (handles email-confirm flows where signUp didn't create it yet).
      const desired = data.user?.user_metadata?.username
        || data.user?.email?.split('@')[0]
        || ('player_' + data.user.id.slice(0, 6));
      await client.from('profiles').upsert({ id: data.user.id, username: desired }, { onConflict: 'id' });
      return data;
    },

    async signOut() {
      if (!client) return;
      await client.auth.signOut();
    },

    onAuthChange(cb) {
      if (!client) return () => {};
      const sub = client.auth.onAuthStateChange((event, session) => cb(event, session));
      return () => sub.data.subscription.unsubscribe();
    },

    /* Save a completed game.
       Returns { ok: true } on success, { ok: false, error } otherwise.
       Includes one automatic retry with backoff for transient network blips. */
    async saveScore({ mode, difficulty, score, correct, asked, bestStreak }) {
      if (!client) return { ok: false, error: new Error('Cloud not configured') };
      const user = await this.currentUser();
      if (!user) return { ok: false, error: new Error('Not signed in') };
      const row = {
        user_id: user.id,
        mode, difficulty,
        score: Math.round(score) | 0,
        correct: correct | 0,
        asked: asked | 0,
        best_streak: bestStreak | 0
      };
      // Defensive: refuse to save obvious garbage so the table stays clean
      if (row.asked < 1 || row.score < 0) return { ok: false, error: new Error('Invalid score payload') };

      const tryInsert = async () => {
        const { data, error } = await client.from('scores').insert(row).select('id').single();
        return { data, error };
      };

      let attempt = await tryInsert();
      if (attempt.error) {
        // One retry after 700ms — handles transient JWT refresh / network hiccups
        await new Promise(r => setTimeout(r, 700));
        attempt = await tryInsert();
      }
      if (attempt.error) {
        console.warn('saveScore failed', attempt.error);
        return { ok: false, error: attempt.error };
      }
      return { ok: true, id: attempt.data?.id };
    },

    async myAggregate() {
      if (!client) return null;
      const user = await this.currentUser();
      if (!user) return null;
      const { data } = await client.from('user_stats').select('*').eq('user_id', user.id).maybeSingle();
      return data;
    },

    async myBestPerMode() {
      if (!client) return {};
      const user = await this.currentUser();
      if (!user) return {};
      const { data } = await client.from('scores').select('mode, score').eq('user_id', user.id);
      const best = {};
      (data || []).forEach(r => { if (!best[r.mode] || r.score > best[r.mode]) best[r.mode] = r.score; });
      return best;
    },

    /* Top scores. Two independent queries (no embedded join) because the
       FK on scores.user_id points at auth.users(id), not profiles.id, so
       PostgREST can't infer the relationship. We also DEDUPE by user_id
       client-side — only the user's best run shows up in the list. */
    async leaderboard(mode, limit = 50) {
      if (!client) return [];
      // Pull a generous candidate set so dedupe still leaves us a full list
      const candidatePool = Math.max(limit * 6, 200);
      let q = client.from('scores')
        .select('score, mode, difficulty, correct, asked, best_streak, created_at, user_id')
        .order('score', { ascending: false })
        .limit(candidatePool);
      if (mode && mode !== 'all') q = q.eq('mode', mode);
      const { data: scores, error } = await q;
      if (error) {
        console.warn('leaderboard scores query failed', error);
        throw error;
      }
      if (!scores || !scores.length) return [];

      // Dedupe: keep only the highest-scoring row per user_id.
      // (Scores are already ordered desc, so the first occurrence wins.)
      const seen = new Set();
      const top = [];
      for (const row of scores) {
        if (seen.has(row.user_id)) continue;
        seen.add(row.user_id);
        top.push(row);
        if (top.length >= limit) break;
      }

      const ids = [...new Set(top.map(r => r.user_id))];
      // Use `*` instead of explicit columns so this query keeps working
      // whether or not the new schema (avatar, is_admin) has been applied.
      // If the new columns are missing, `p.avatar` / `p.is_admin` are
      // simply undefined and we fall back gracefully.
      const { data: profiles, error: pErr } = await client
        .from('profiles')
        .select('*')
        .in('id', ids);
      if (pErr) {
        console.warn('leaderboard profiles query failed — usernames will be missing', pErr);
      }
      const profById = {};
      (profiles || []).forEach(p => { profById[p.id] = p; });

      return top.map(r => {
        const p = profById[r.user_id] || {};
        return {
          score: r.score,
          mode: r.mode,
          difficulty: r.difficulty,
          correct: r.correct,
          asked: r.asked,
          bestStreak: r.best_streak,
          username: p.username || 'player',
          avatar:   p.avatar  || null,
          isAdmin:  !!p.is_admin,
          userId:   r.user_id,
          createdAt: r.created_at
        };
      });
    },

    /* My rank in a mode (or 'all'). Returns { rank, total, myBest } */
    async myRank(mode) {
      if (!client) return null;
      const user = await this.currentUser();
      if (!user) return null;

      // Get my best score (in this mode, or overall)
      let myQ = client.from('scores').select('score').eq('user_id', user.id);
      if (mode && mode !== 'all') myQ = myQ.eq('mode', mode);
      const { data: myRows } = await myQ.order('score', { ascending: false }).limit(1);
      if (!myRows || !myRows.length) return { rank: null, total: 0, myBest: 0 };
      const myBest = myRows[0].score;

      // Count how many *unique users* have a higher single score
      // (We approximate: count score rows higher than myBest, capped.)
      let cQ = client.from('scores').select('user_id', { count: 'exact', head: true }).gt('score', myBest);
      if (mode && mode !== 'all') cQ = cQ.eq('mode', mode);
      const { count: above } = await cQ;
      // Total players with at least one score in this mode
      let tQ = client.from('scores').select('user_id', { count: 'exact', head: true });
      if (mode && mode !== 'all') tQ = tQ.eq('mode', mode);
      const { count: total } = await tQ;
      return { rank: (above || 0) + 1, total: total || 0, myBest };
    },

    /* Update my profile username (must be unique). Throws on conflict. */
    async updateUsername(newName) {
      if (!client) throw new Error('Cloud not configured');
      const user = await this.currentUser();
      if (!user) throw new Error('Not signed in');
      if (!/^[a-zA-Z0-9_]{2,20}$/.test(newName)) {
        throw new Error('Username: 2–20 chars, letters/numbers/underscore.');
      }
      // Check availability (excluding myself)
      const { data: existing } = await client
        .from('profiles').select('id').eq('username', newName).maybeSingle();
      if (existing && existing.id !== user.id) throw new Error('That username is taken');
      const { error } = await client.from('profiles').update({ username: newName }).eq('id', user.id);
      if (error) throw error;
      return newName;
    },

    /* Update my profile picture. Pass either a base64 data URL string,
       or null to clear it. The DB has a CHECK constraint capping the
       length at 200000 chars (~150KB image). RLS makes sure I can only
       update my own row. */
    async updateAvatar(dataUrl) {
      if (!client) throw new Error('Cloud not configured');
      const user = await this.currentUser();
      if (!user) throw new Error('Not signed in');
      if (dataUrl != null && typeof dataUrl !== 'string') {
        throw new Error('Avatar must be a data URL string or null');
      }
      if (dataUrl && dataUrl.length > 200000) {
        throw new Error('Avatar too large after compression — try a smaller image.');
      }
      const { error } = await client.from('profiles').update({ avatar: dataUrl }).eq('id', user.id);
      if (error) throw error;
      return true;
    },

    /* Top-3 podium across *all* modes for the homepage strip */
    async globalTop(limit = 3) {
      return this.leaderboard('all', limit);
    },

    /* Run a series of read/write probes against your Supabase project.
       Open DevTools console and call: Cloud.diagnose()
       Each step logs ✅ / ❌ so you can see exactly where it breaks. */
    async diagnose() {
      const log = (icon, msg, extra) => console.log(`${icon} ${msg}`, extra || '');
      if (!configured) { log('❌', 'Not configured — config.js is missing SUPABASE_URL or SUPABASE_ANON_KEY'); return; }
      log('✅', 'config.js loaded');

      const user = await this.currentUser();
      if (!user) { log('⚠️', 'Not signed in — many checks will be skipped'); }
      else log('✅', 'Signed in as', user.email);

      // 1. profiles SELECT (public read should always work)
      try {
        const { data, error } = await client.from('profiles').select('id, username').limit(1);
        if (error) log('❌', 'SELECT profiles failed', error);
        else log('✅', 'SELECT profiles works', data?.length ? `(${data.length} row example)` : '(empty)');
      } catch (e) { log('❌', 'SELECT profiles threw', e); }

      // 2. scores SELECT (public read)
      try {
        const { data, error } = await client.from('scores').select('id, mode, score').limit(1);
        if (error) log('❌', 'SELECT scores failed', error);
        else log('✅', 'SELECT scores works', data?.length ? `(${data.length} example row)` : '(empty)');
      } catch (e) { log('❌', 'SELECT scores threw', e); }

      // 3. user_stats view
      try {
        const { error } = await client.from('user_stats').select('user_id').limit(1);
        if (error) log('❌', 'SELECT user_stats failed', error);
        else log('✅', 'user_stats view exists');
      } catch (e) { log('❌', 'SELECT user_stats threw', e); }

      if (user) {
        // 4. own profile exists
        const { data: prof, error: pErr } = await client.from('profiles').select('*').eq('id', user.id).maybeSingle();
        if (pErr) log('❌', 'SELECT own profile failed', pErr);
        else if (!prof) log('❌', 'No profile row for current user — sign out & back in to recreate it');
        else log('✅', 'Profile row exists', prof.username);

        // 5. test insert (a tiny dummy that we delete)
        const probe = { user_id: user.id, mode: 'capital-to-country', difficulty: 'easy',
                        score: 0, correct: 0, asked: 1, best_streak: 0 };
        const { data: ins, error: iErr } = await client.from('scores').insert(probe).select('id').single();
        if (iErr) log('❌', 'INSERT scores failed', iErr);
        else {
          log('✅', 'INSERT scores works (probe id:', ins.id, ')');
          // Clean up the probe row
          const { error: dErr } = await client.from('scores').delete().eq('id', ins.id);
          if (dErr) log('⚠️', 'Could not delete probe row (this is OK; it will be score 0)', dErr);
          else log('✅', 'Cleaned up probe row');
        }
      }
      console.log('\n— Diagnosis complete —');
    }
  };

  window.Cloud = Cloud;
})();
