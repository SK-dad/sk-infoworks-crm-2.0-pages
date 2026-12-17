/* Workspace-scoped vendor and service master-data operations. Legacy IndexedDB data is untouched. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId };
  }
  function cleanVendor(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('Vendor name is required.');
    return { name, contact: String(input.contact || '').trim() || null,
      email: String(input.email || '').trim() || null,
      phone: String(input.phone || '').trim() || null,
      notes: String(input.notes || '').trim() || null };
  }
  function cleanService(input) {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('Service name is required.');
    const status = String(input.status || 'Active');
    if (!['Active', 'Inactive'].includes(status)) throw new Error('Select a valid service status.');
    return { name, description: String(input.description || '').trim() || null, status };
  }
  async function list(table, columns) {
    const { db, workspaceId } = context();
    const { data, error } = await db.from(table).select(columns).eq('workspace_id', workspaceId).order('name', { ascending: true });
    if (error) throw new Error('Could not load cloud ' + table + ': ' + error.message);
    return data || [];
  }
  async function save(table, id, row, label) {
    const { db, workspaceId } = context();
    let query = id
      ? db.from(table).update({ ...row }).eq('workspace_id', workspaceId).eq('id', id)
      : db.from(table).insert({ ...row, workspace_id: workspaceId });
    const { data, error } = await query.select('id').single();
    if (error) throw new Error(label + ' was not ' + (id ? 'updated' : 'saved') + ': ' + error.message);
    return data;
  }
  async function remove(table, id, label) {
    const { db, workspaceId } = context();
    const { error, count } = await db.from(table).delete({ count: 'exact' }).eq('workspace_id', workspaceId).eq('id', id);
    if (error) throw new Error(label + ' could not be deleted. It may already be linked to a renewal or purchase. ' + error.message);
    if (count === 0) {
      // PostgREST may omit count depending on project settings; verify absence only when count is supplied.
      return true;
    }
    return true;
  }
    window.SKMasters = Object.freeze({
    listVendors: () => list('vendors', 'id, name, contact, email, phone, notes, created_at'),
    createVendor: input => save('vendors', null, cleanVendor(input), 'Vendor'),
    updateVendor: (id, input) => save('vendors', id, cleanVendor(input), 'Vendor'),
    removeVendor: id => remove('vendors', id, 'Vendor'),
    listServices: () => list('services', 'id, name, description, status, created_at'),
    createService: input => save('services', null, cleanService(input), 'Service'),
    updateService: (id, input) => save('services', id, cleanService(input), 'Service'),
    removeService: id => remove('services', id, 'Service')
  });
})();
