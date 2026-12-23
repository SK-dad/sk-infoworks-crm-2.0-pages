/* Workspace-scoped client master-data operations. No local records are migrated or deleted. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId };
  }
  function clean(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('Client name is required.');
    const status = String(input.status || 'Active');
    if (!['Active', 'Inactive', 'Prospect'].includes(status)) throw new Error('Select a valid client status.');
    const transitionStatus = String(input.transition_status || '').trim() || null;
    const transitionStages = ['Demo', 'Approval Pending', 'Processing/In Transit', 'Converted to Active Subscription', 'Not Renewing', 'Cancelled'];
    if (transitionStatus && !transitionStages.includes(transitionStatus)) throw new Error('Select a valid customer transition stage.');
    return { name, company: String(input.company || '').trim() || null,
      phone: String(input.phone || '').trim() || null,
      email: String(input.email || '').trim() || null,
      status, transition_status: transitionStatus, notes: String(input.notes || '').trim() || null };
  }
  async function list() {
    const { db, workspaceId } = context();
    const { data, error } = await db.from('clients').select('id, name, company, phone, email, status, transition_status, notes, created_at, updated_at')
      .eq('workspace_id', workspaceId).order('name', { ascending: true });
    if (error) throw new Error('Could not load cloud clients: ' + error.message);
    return data || [];
  }
  async function create(input) {
    const { db, workspaceId } = context();
    const row = { ...clean(input), workspace_id: workspaceId };
    const { data, error } = await db.from('clients').insert(row).select('id').single();
    if (error) throw new Error('Client was not saved to the cloud: ' + error.message);
    return data;
  }
  async function update(id, input) {
    const { db, workspaceId } = context();
    const { data, error } = await db.from('clients').update({ ...clean(input), updated_at: new Date().toISOString() })
      .eq('workspace_id', workspaceId).eq('id', id).select('id').single();
    if (error) throw new Error('Client was not updated: ' + error.message);
    if (!data) throw new Error('Client not found in this workspace.');
    return data;
  }
  async function remove(id) {
    const { db, workspaceId } = context();
    const { error } = await db.from('clients').delete().eq('workspace_id', workspaceId).eq('id', id);
    if (error) throw new Error('Client could not be deleted. It may be linked to a renewal. ' + error.message);
  }
  window.SKClients = Object.freeze({ list, create, update, remove });
})();
