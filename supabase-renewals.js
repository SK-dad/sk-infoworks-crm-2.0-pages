/* Workspace-scoped renewal operations. Financial ledger entries are immutable and protected. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId };
  }
  const money = value => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || Math.round(n * 100) !== n * 100) throw new Error('Enter valid non-negative amounts with up to two decimal places.');
    return n;
  };
  async function list() {
    const { db, workspaceId } = context();
    const { data, error } = await db.from('renewals').select(`id, client_id, service_id, renewal_date, service_start_date, service_end_date, billing_cycle, subscription_months, renewal_type, parent_renewal_id, additional_user_billing_mode, user_count, client_per_user_price, vendor_per_user_price, installation_charge, installation_cost, selling_price, vendor_cost, vendor_id, vendor_reference, notes, created_at, updated_at, clients(name, company), services(name), vendors(name), partner_costs(id, partner_id, calculation_type, calculation_base, rate, amount, notes, partners(name))`).eq('workspace_id', workspaceId).order('renewal_date', { ascending: true });
    if (error) throw new Error('Could not load cloud renewals: ' + error.message);
    return (data || []).map(r => ({ ...r, client_name: r.clients?.name || '—', company: r.clients?.company || '', service_name: r.services?.name || '—', vendor_name: r.vendors?.name || '—', partner: r.partner_costs?.[0] || null }));
  }
  async function options() {
    const { db, workspaceId } = context();
    // Vendors intentionally have no status column in SUPABASE_SCHEMA_V1.sql.
    // Query each master with only the columns that actually exist.
    const queries = [
      ['clients', db.from('clients').select('id,name,status').eq('workspace_id', workspaceId).order('name')],
      ['services', db.from('services').select('id,name,status').eq('workspace_id', workspaceId).order('name')],
      ['vendors', db.from('vendors').select('id,name').eq('workspace_id', workspaceId).order('name')],
      ['partners', db.from('partners').select('id,name,status').eq('workspace_id', workspaceId).eq('status','Active').order('name')]
    ];
    const results = await Promise.all(queries.map(([, query]) => query));
    for (let i=0;i<results.length;i++) if (results[i].error) throw new Error('Could not load ' + queries[i][0] + ': ' + results[i].error.message);
    return Object.fromEntries(queries.map(([table],i)=>[table,results[i].data||[]]));
  }
  function clean(input) {
    if (!input.client_id) throw new Error('Select a client.');
    if (!input.service_id) throw new Error('Select a service.');
    if (!input.renewal_date) throw new Error('Renewal date is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.renewal_date)) throw new Error('Enter a valid renewal date.');
    const cycle = String(input.billing_cycle || 'Monthly');
    if (!['Monthly','Quarterly','Half-yearly','Yearly','Custom','Other'].includes(cycle)) throw new Error('Select a valid billing cycle.');
    const users = Math.max(1, Math.floor(Number(input.user_count || 1)));
    // Per-user prices are monthly rates. Annual vendor terms include one free month.
    const clientUnit = money(input.client_per_user_price ?? input.selling_price);
    const vendorUnit = money(input.vendor_per_user_price ?? input.vendor_cost ?? 0);
    const presetMonths = ({ Monthly: 1, Quarterly: 3, 'Half-yearly': 6, Yearly: 12, Other: 1 })[cycle];
    const cycleMonths = cycle === 'Custom' ? Number(input.subscription_months) : presetMonths;
    if (!Number.isInteger(cycleMonths) || cycleMonths < 1 || cycleMonths > 120) throw new Error('Enter a custom subscription duration between 1 and 120 months.');
    const vendorMonths = cycle === 'Yearly' ? 11 : cycleMonths;
    const clientTotal = Math.round(clientUnit * users * cycleMonths * 100) / 100;
    const vendorTotal = Math.round(vendorUnit * users * vendorMonths * 100) / 100;
    const validDate = v => !v || /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!validDate(input.service_start_date) || !validDate(input.service_end_date)) throw new Error('Enter valid subscription start and end dates.');
    if (input.service_start_date && input.service_end_date && input.service_end_date < input.service_start_date) throw new Error('Subscription end date cannot be before start date.');
    if (input.renewal_type === 'additional_users' && !input.parent_renewal_id) throw new Error('Choose the existing subscription for the additional users.');
    return { client_id: input.client_id, service_id: input.service_id, renewal_date: input.renewal_date, service_start_date: input.service_start_date || null, service_end_date: input.service_end_date || null, billing_cycle: cycle, subscription_months: cycleMonths, renewal_type: input.renewal_type === 'additional_users' ? 'additional_users' : 'subscription', parent_renewal_id: input.parent_renewal_id || null, additional_user_billing_mode: input.additional_user_billing_mode || null, user_count: users, client_per_user_price: clientUnit, vendor_per_user_price: vendorUnit, installation_charge: money(input.installation_charge || 0), installation_cost: money(input.installation_cost || 0), selling_price: clientTotal, vendor_cost: vendorTotal, vendor_id: input.vendor_id || null,
      vendor_reference: String(input.vendor_reference || '').trim() || null, notes: String(input.notes || '').trim() || null };
  }
  async function savePartner(db, workspaceId, renewalId, input) {
    const { data: existing, error: readError } = await db.from('partner_costs').select('id').eq('workspace_id', workspaceId).eq('renewal_id', renewalId);
    if (readError) throw new Error('Could not verify partner cost: ' + readError.message);
    if (!input.partner_id) {
      if (existing?.length) { const { error } = await db.from('partner_costs').delete().eq('workspace_id', workspaceId).eq('renewal_id', renewalId); if (error) throw new Error('Could not clear optional partner cost: ' + error.message); }
      return;
    }
    const amount = money(input.partner_amount || 0);
    const row = { workspace_id: workspaceId, renewal_id: renewalId, partner_id: input.partner_id, calculation_type: 'Fixed', calculation_base: null, rate: null, amount, notes: 'Fixed partner cost recorded for this renewal.' };
    if (existing?.length) { const { error } = await db.from('partner_costs').update(row).eq('workspace_id', workspaceId).eq('id', existing[0].id); if (error) throw new Error('Renewal saved but partner cost update failed: ' + error.message); }
    else { const { error } = await db.from('partner_costs').insert(row); if (error) throw new Error('Renewal saved but partner cost could not be added: ' + error.message); }
  }
  async function create(input) {
    const { db, workspaceId } = context(); const row = clean(input);
    const { data, error } = await db.from('renewals').insert({ ...row, workspace_id: workspaceId }).select('id').single();
    if (error) throw new Error('Renewal was not saved: ' + error.message);
    try { await savePartner(db, workspaceId, data.id, input); } catch (e) { throw new Error('Renewal was created, but its optional partner cost needs attention. ' + e.message); }
    return data;
  }
  async function update(id, input) {
    const { db, workspaceId } = context(); const row = clean(input);
    const { data: payments, error: paymentError } = await db.from('payments').select('id').eq('workspace_id', workspaceId).eq('renewal_id', id).limit(1);
    if (paymentError) throw new Error('Could not verify payment history; renewal was not changed. ' + paymentError.message);
    const { data: current, error: currentError } = await db.from('renewals').select('selling_price').eq('workspace_id', workspaceId).eq('id', id).single();
    if (currentError) throw new Error('Could not load renewal; no changes made. ' + currentError.message);
    if (payments?.length && Number(current.selling_price) !== row.selling_price) throw new Error('This renewal has payment history. Its client billing amount is locked to protect the ledger.');
    const { error } = await db.from('renewals').update({ ...row, updated_at: new Date().toISOString() }).eq('workspace_id', workspaceId).eq('id', id);
    if (error) throw new Error('Renewal was not updated: ' + error.message);
    await savePartner(db, workspaceId, id, input);
  }
  async function remove(id) {
    const { db, workspaceId } = context();
    const { data: payments, error: paymentError } = await db.from('payments').select('id').eq('workspace_id', workspaceId).eq('renewal_id', id).limit(1);
    if (paymentError) throw new Error('Could not verify payment history; renewal was not deleted. ' + paymentError.message);
    if (payments?.length) throw new Error('This renewal has payment history and cannot be deleted. Keep the financial record intact.');
    const { error } = await db.from('renewals').delete().eq('workspace_id', workspaceId).eq('id', id);
    if (error) throw new Error('Renewal could not be deleted. It may be linked to another financial record. ' + error.message);
  }
  window.SKRenewals = Object.freeze({ list, options, create, update, remove });
})();
