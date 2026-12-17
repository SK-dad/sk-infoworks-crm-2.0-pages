/* Workspace-scoped operating expense records. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId, role: window.SKAuth.membership.role };
  }
  function clean(input) {
    const expense_date = String(input.expense_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expense_date) || Number.isNaN(Date.parse(expense_date + 'T00:00:00Z'))) throw new Error('Select a valid expense date.');
    const category = String(input.category || '').trim();
    if (!category) throw new Error('Expense category is required.');
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== amount * 100) throw new Error('Enter an amount greater than zero with up to two decimal places.');
    const status = String(input.status || 'Paid');
    if (!['Paid', 'Outstanding'].includes(status)) throw new Error('Select a valid payment status.');
    return { expense_date, category, description: String(input.description || '').trim() || null, amount, status, notes: String(input.notes || '').trim() || null };
  }
  async function list() {
    const { db, workspaceId } = context();
    const { data, error } = await db.from('expenses').select('id, expense_date, category, description, amount, status, renewal_id, client_id, notes, created_at').eq('workspace_id', workspaceId).order('expense_date', { ascending: false }).order('created_at', { ascending: false });
    if (error) throw new Error('Could not load cloud expenses: ' + error.message);
    return data || [];
  }
  async function save(id, input) {
    const { db, workspaceId } = context();
    const row = clean(input);
    const query = id ? db.from('expenses').update(row).eq('workspace_id', workspaceId).eq('id', id) : db.from('expenses').insert({ ...row, workspace_id: workspaceId });
    const { data, error } = await query.select('id').single();
    if (error) throw new Error('Expense could not be ' + (id ? 'updated: ' : 'saved: ') + error.message);
    return data;
  }
  async function remove(id) {
    const { db, workspaceId } = context();
    const { error } = await db.from('expenses').delete().eq('workspace_id', workspaceId).eq('id', id);
    if (error) throw new Error('Expense could not be deleted: ' + error.message);
  }
  window.SKExpenses = Object.freeze({ list, create: input => save(null, input), update: save, remove });
})();
