/* Workspace-scoped cloud export. Restore is intentionally not exposed until a transactional,
 * schema-aware restore RPC has been implemented and validated. RLS remains the data boundary. */
(function () {
  'use strict';
  const TABLES = ['clients','services','vendors','renewals','purchases','partners','partner_costs','expenses','payments','partner_payments','one_time_sales','one_time_sale_payments'];
  function context() {
    const membership = window.SKAuth && window.SKAuth.membership;
    if (!membership) throw new Error('Your workspace session is not ready. Sign in again.');
    if (!['owner','admin'].includes(membership.role)) throw new Error('Only workspace owners and admins can export a cloud backup.');
    return { db: window.SKAuth.getClient(), membership };
  }
  async function readTable(db, table, workspaceId) {
    const rows = [];
    const pageSize = 500;
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await db.from(table).select('*').eq('workspace_id', workspaceId).order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, from + pageSize - 1);
      if (error) throw new Error(`Cloud backup stopped while reading ${table}: ${error.message}`);
      rows.push(...(data || []));
      if (!data || data.length < pageSize) break;
    }
    return rows;
  }
  async function exportWorkspace() {
    const { db, membership } = context();
    const { data: workspace, error: workspaceError } = await db.from('workspaces').select('id,name,created_at').eq('id', membership.workspaceId).single();
    if (workspaceError) throw new Error('Could not verify workspace for backup: ' + workspaceError.message);
    const data = {};
    for (const table of TABLES) data[table] = await readTable(db, table, membership.workspaceId);
    const recordCounts = Object.fromEntries(TABLES.map(table => [table, data[table].length]));
    const payload = {
      app: 'SK Infoworks CRM', format: 'skcrm-cloud-workspace-backup', version: 1,
      exported_at: new Date().toISOString(), workspace, tables: TABLES,
      record_counts: recordCounts, data,
      restore_status: 'export-only; restore requires a separately validated transactional restore procedure'
    };
    // Hash the payload before adding the integrity block, then store the digest in the file.
    // Verification: remove `integrity` and SHA-256 hash the compact JSON serialization.
    let digest = null;
    if (window.crypto && window.crypto.subtle && window.TextEncoder) {
      const hashInput = JSON.stringify(payload);
      const hash = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(hashInput));
      digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      payload.integrity = { algorithm: 'SHA-256', digest, scope: 'JSON payload excluding integrity property' };
    } else {
      payload.integrity = { algorithm: null, digest: null, scope: 'Checksum unavailable in this browser' };
    }
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    a.href = url;
    a.download = `sk-infoworks-cloud-backup-${stamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    return { workspace: workspace.name, counts: recordCounts, digest };
  }
  window.SKCloudBackup = Object.freeze({ exportWorkspace });
})();
