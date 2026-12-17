/* Supabase Auth bootstrap for the isolated SK CRM DEV build.
 * Authenticates users and resolves their single active workspace membership.
 */
(function () {
  'use strict';
  let client = null;
  let activeMembership = null;
  let authSubscription = null;

  function getClient() {
    if (client) return client;
    const cfg = window.SK_SUPABASE_CONFIG;
    if (!cfg || !cfg.url || !cfg.publishableKey) throw new Error('Supabase browser configuration is missing.');
    if (!window.supabase || typeof window.supabase.createClient !== 'function') throw new Error('Supabase SDK did not load. Check your internet connection and reload.');
    client = window.supabase.createClient(cfg.url, cfg.publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    });
    return client;
  }

  async function resolveMembership(user) {
    const sb = getClient();
    const { data, error } = await sb.from('workspace_members')
      .select('workspace_id, role')
      .eq('user_id', user.id);
    if (error) throw new Error('Signed in, but workspace access could not be verified: ' + error.message);
    if (!data || data.length !== 1) {
      throw new Error(data && data.length > 1
        ? 'This account has more than one workspace membership. Workspace selection must be configured before continuing.'
        : 'This account has no workspace membership. Ask the workspace owner to complete setup.');
    }
    const membership = data[0];
    const { data: workspace, error: workspaceError } = await sb.from('workspaces')
      .select('id, name').eq('id', membership.workspace_id).single();
    if (workspaceError) throw new Error('Workspace details could not be loaded: ' + workspaceError.message);
    activeMembership = { workspaceId: membership.workspace_id, role: membership.role, workspaceName: workspace.name, userId: user.id, email: user.email };
    return activeMembership;
  }

  async function signIn(email, password) {
    const sb = getClient();
    const { data, error } = await sb.auth.signInWithPassword({ email: String(email).trim(), password });
    if (error) throw error;
    try {
      await resolveMembership(data.user);
      return { user: data.user, membership: activeMembership };
    } catch (e) {
      await sb.auth.signOut();
      activeMembership = null;
      throw e;
    }
  }

  async function restoreSession() {
    const sb = getClient();
    const { data, error } = await sb.auth.getSession();
    if (error) throw error;
    if (!data.session) return null;
    try { return await resolveMembership(data.session.user); }
    catch (e) { await sb.auth.signOut(); activeMembership = null; throw e; }
  }

  async function signOut() {
    const sb = getClient();
    const { error } = await sb.auth.signOut();
    if (error) throw error;
    activeMembership = null;
  }

  function onAuthStateChange(callback) {
    const sb = getClient();
    if (authSubscription) authSubscription.unsubscribe();
    const result = sb.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || !session) callback(null, event);
    });
    authSubscription = result.data.subscription;
  }

  window.SKAuth = Object.freeze({ getClient, signIn, restoreSession, signOut, onAuthStateChange, get membership() { return activeMembership; } });
})();
