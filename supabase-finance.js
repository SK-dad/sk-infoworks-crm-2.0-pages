/* Workspace-scoped financial ledger access. All payment writes use database RPCs. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId, role: window.SKAuth.membership.role };
  }
  function amount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || Math.round(n * 100) !== n * 100) throw new Error('Enter a positive amount with up to two decimal places.');
    return n;
  }
  function date(value, label) {
    const s = String(value || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z'))) throw new Error(label + ' is required.');
    return s;
  }
  async function listBalances() {
    const { db, workspaceId } = context();
    const [renewals, purchases] = await Promise.all([
      db.from('renewal_balances').select('id, workspace_id, client_id, service_id, renewal_date, billing_cycle, selling_price, vendor_cost, vendor_id, client_paid, client_due, payment_status, clients(name, company), services(name), vendors(name)').eq('workspace_id', workspaceId).order('renewal_date', { ascending: true }),
      db.from('purchase_balances_with_renewal').select('id, workspace_id, vendor_id, renewal_id, invoice_no, invoice_date, due_date, amount, paid_amount, amount_due, payment_status, vendors(name)').eq('workspace_id', workspaceId).order('due_date', { ascending: true })
    ]);
    if (renewals.error) throw new Error('Could not load client receivables: ' + renewals.error.message);
    if (purchases.error) throw new Error('Could not load vendor payables: ' + purchases.error.message);
    return { renewals: renewals.data || [], purchases: purchases.data || [] };
  }

  async function linkPurchaseToRenewal(purchaseId, renewalId) {
    const { db, workspaceId } = context();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(purchaseId || ''))) throw new Error('Select a valid vendor invoice.');
    if (renewalId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(renewalId))) throw new Error('Select a valid client renewal.');
    const { error } = await db.from('purchases').update({ renewal_id: renewalId || null }).eq('workspace_id', workspaceId).eq('id', purchaseId);
    if (error) throw new Error('Could not link vendor invoice to client renewal: ' + error.message);
  }

  async function updatePurchaseRecord(id, input) {
    const { db, workspaceId } = context();
    const recordId = String(id || '').trim();
    const vendorId = String(input.vendor_id || '').trim();
    const renewalId = String(input.renewal_id || '').trim() || null;
    const invoiceNo = String(input.invoice_no || '').trim();
    const dueDate = String(input.due_date || '');
    const total = Number(input.amount);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuid.test(recordId) || !uuid.test(vendorId) || (renewalId && !uuid.test(renewalId))) throw new Error('Select a valid vendor and linked client renewal.');
    if (!Number.isFinite(total) || total < 0 || Math.round(total * 100) !== total * 100) throw new Error('Enter a valid purchase amount with up to two decimal places.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw new Error('Enter a valid due date.');
    const { data: current, error: readError } = await db.from('purchase_balances_with_renewal')
      .select('id, amount, paid_amount').eq('workspace_id', workspaceId).eq('id', recordId).single();
    if (readError || !current) throw new Error('Could not verify this purchase. No changes were made. ' + (readError?.message || 'Record not found.'));
    if (total < Number(current.paid_amount || 0)) throw new Error('Purchase amount cannot be lower than payments already recorded.');
    const { data: ledger, error: ledgerError } = await db.from('payments').select('id').eq('workspace_id', workspaceId).eq('purchase_id', recordId).limit(1);
    if (ledgerError) throw new Error('Could not verify payment history. No changes were made. ' + ledgerError.message);
    if (ledger?.length && Math.round(total * 100) !== Math.round(Number(current.amount || 0) * 100)) {
      throw new Error('This purchase has payment history. Its amount is locked to protect the payment ledger.');
    }
    if (ledger?.length) {
      const { data: original, error: originalError } = await db.from('purchases').select('vendor_id, renewal_id').eq('workspace_id', workspaceId).eq('id', recordId).single();
      if (originalError || !original) throw new Error('Could not verify the original vendor/client link. No changes were made.');
      if (String(original.vendor_id) !== vendorId || String(original.renewal_id || '') !== String(renewalId || '')) {
        throw new Error('This purchase has payment history. Its vendor and client link are locked to preserve payment attribution.');
      }
    }
    const { error } = await db.from('purchases').update({
      vendor_id: vendorId, renewal_id: renewalId, invoice_no: invoiceNo || null,
      due_date: dueDate, amount: total
    }).eq('workspace_id', workspaceId).eq('id', recordId);
    if (error) throw new Error('Purchase was not updated: ' + error.message);
  }

  async function listPayments() {
    const { db, workspaceId } = context();
    const { data, error } = await db.from('payments')
      .select('id, direction, renewal_id, purchase_id, amount, payment_date, party_name, reference, notes, created_at, entry_type, reversal_of_payment_id, reversal_reason')
      .eq('workspace_id', workspaceId).order('payment_date', { ascending: false }).order('created_at', { ascending: false });
    if (error) throw new Error('Could not load payment history: ' + error.message);
    return data || [];
  }
  async function options() {
    // Use the same workspace-scoped balance views as Financials, then filter
    // outstanding rows in the client. This keeps the payment selector aligned
    // with the balances displayed on screen and avoids view-filter discrepancies.
    const balances = await listBalances();
    const renewals = (balances.renewals || []).filter(r => Number(r.client_due || 0) > 0);
    const purchases = (balances.purchases || []).filter(r => Number(r.amount_due || 0) > 0);
    return { renewals, purchases };
  }
  async function record(input) {
    const { db, workspaceId } = context();
    const direction = String(input.direction || '');
    if (!['in', 'out'].includes(direction)) throw new Error('Select receipt or vendor payment.');
    const targetId = String(input.targetId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId)) throw new Error('Select a valid cloud financial record.');
    const paymentDate = date(input.paymentDate, 'Payment date');
    const reference = String(input.reference || '').trim();
    const notes = String(input.notes || '').trim();
    const { data, error } = await db.rpc('record_payment', {
      p_workspace_id: workspaceId, p_direction: direction, p_target_id: targetId,
      p_amount: amount(input.amount), p_payment_date: paymentDate,
      p_reference: reference || null, p_notes: notes || null
    });
    if (error) throw new Error('Payment was not recorded: ' + error.message);
    return data;
  }
  async function reverse(input) {
    const { db, workspaceId, role } = context();
    if (!['owner', 'admin'].includes(String(role).toLowerCase())) throw new Error('Only workspace owners or admins can reverse payments.');
    const paymentId = String(input.paymentId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(paymentId)) throw new Error('Select a valid original payment.');
    const reversalDate = date(input.reversalDate, 'Reversal date');
    const reason = String(input.reason || '').trim();
    if (reason.length < 3 || reason.length > 500) throw new Error('Enter a reversal reason between 3 and 500 characters.');
    const { data, error } = await db.rpc('reverse_payment', {
      p_workspace_id: workspaceId, p_payment_id: paymentId, p_reversal_date: reversalDate, p_reason: reason
    });
    if (error) throw new Error('Payment reversal was not recorded: ' + error.message);
    return data;
  }
  async function listPartnerFinance() {
    const { db, workspaceId } = context();
    const [balances, payments] = await Promise.all([
      db.from('partner_cost_balances').select('partner_cost_id,workspace_id,renewal_id,partner_id,cost_amount,partner_name,client_name,service_name,renewal_date,paid_amount,amount_due').eq('workspace_id', workspaceId).order('renewal_date', { ascending: true }),
      db.from('partner_payments').select('id,partner_cost_id,partner_id,amount,payment_date,reference,notes,entry_type,reversal_of_partner_payment_id,reversal_reason,created_at').eq('workspace_id', workspaceId).order('payment_date', { ascending: false }).order('created_at', { ascending: false })
    ]);
    if (balances.error) throw new Error('Could not load partner payables. Apply the partner-payments migration first: ' + balances.error.message);
    if (payments.error) throw new Error('Could not load partner payment history: ' + payments.error.message);
    return { balances: balances.data || [], payments: payments.data || [] };
  }
  async function recordPartnerPayment(input) {
    const { db, workspaceId } = context();
    const targetId = String(input.partnerCostId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId)) throw new Error('Select a valid partner payable.');
    const { data, error } = await db.rpc('record_partner_payment', { p_workspace_id: workspaceId, p_partner_cost_id: targetId, p_amount: amount(input.amount), p_payment_date: date(input.paymentDate, 'Payment date'), p_reference: String(input.reference || '').trim() || null, p_notes: String(input.notes || '').trim() || null });
    if (error) throw new Error('Partner payment was not recorded: ' + error.message);
    return data;
  }
  async function reversePartnerPayment(input) {
    const { db, workspaceId, role } = context();
    if (!['owner','admin'].includes(String(role).toLowerCase())) throw new Error('Only workspace owners or admins can reverse partner payments.');
    const id = String(input.paymentId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Select a valid original partner payment.');
    const { data, error } = await db.rpc('reverse_partner_payment', { p_workspace_id: workspaceId, p_partner_payment_id: id, p_reversal_date: date(input.reversalDate, 'Reversal date'), p_reason: String(input.reason || '').trim() });
    if (error) throw new Error('Partner payment reversal failed: ' + error.message);
    return data;
  }
  window.SKFinance = Object.freeze({ listBalances, listPayments, options, record, reverse, linkPurchaseToRenewal, updatePurchaseRecord, listPartnerFinance, recordPartnerPayment, reversePartnerPayment });
})();
