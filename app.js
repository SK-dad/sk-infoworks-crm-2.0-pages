/* SK Infoworks CRM 2.0 — independent client-side foundation */
const DB_NAME='skinfoworks_crm_v2', DB_VERSION=1;
const STORES=['clients','services','renewals','vendors','purchases','payments','partners','expenses','activity'];
let db, currentPage='dashboard';
let dashboardIntent=null;
const $=s=>document.querySelector(s);
const money=n=>'₹'+Number(n||0).toLocaleString('en-IN',{maximumFractionDigits:2});
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function openDB(){return new Promise((resolve,reject)=>{const r=indexedDB.open(DB_NAME,DB_VERSION);r.onupgradeneeded=()=>{const d=r.result;for(const s of STORES)if(!d.objectStoreNames.contains(s))d.createObjectStore(s,{keyPath:'id',autoIncrement:true})};r.onsuccess=()=>{db=r.result;resolve(db)};r.onerror=()=>reject(r.error)})}
function all(store){return new Promise((resolve,reject)=>{const r=db.transaction(store).objectStore(store).getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}
function put(store,data){return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');let key;const r=tx.objectStore(store).put(data);r.onsuccess=()=>{key=r.result};r.onerror=()=>reject(r.error);tx.oncomplete=()=>resolve(key);tx.onerror=()=>reject(tx.error||new Error('Save transaction failed.'));tx.onabort=()=>reject(tx.error||new Error('Save transaction was cancelled.'))})}
function recordPaymentAtomic(store,id,payment){
  if(!['renewals','purchases'].includes(store)) return Promise.reject(new Error('Unsupported payment target.'));
  if(!payment||!['in','out'].includes(payment.direction)) return Promise.reject(new Error('Payment direction must be received or paid.'));
  if((store==='renewals'&&payment.direction!=='in')||(store==='purchases'&&payment.direction!=='out')) return Promise.reject(new Error('Payment direction does not match the selected record type.'));
  return new Promise((resolve,reject)=>{
    const tx=db.transaction([store,'payments'],'readwrite');
    const targetStore=tx.objectStore(store), paymentStore=tx.objectStore('payments');
    let paymentId;
    const request=targetStore.get(Number(id));
    request.onsuccess=()=>{
      const row=request.result;
      if(!row){tx.abort();return;}
      const incoming=payment.direction==='in';
      const total=toCents(incoming?row.sellingPrice:row.amount);
      const paid=toCents((incoming?row.clientPaid:row.paidAmount)||0);
      const amount=toCents(payment.amount);
      if(!Number.isSafeInteger(amount)||amount<=0||!Number.isSafeInteger(total)||total<0||!Number.isSafeInteger(paid)||paid<0||paid>total||amount>total-paid){tx.abort();return;}
      const updated={...row};
      if(incoming){
        updated.clientPaid=(paid+amount)/100;
        updated.clientPaymentStatus=paid+amount>=total?'Paid':'Partially Paid';
      }else{
        updated.paidAmount=(paid+amount)/100;
        updated.vendorPaymentStatus=paid+amount>=total?'Paid':'Partially Paid';
      }
      targetStore.put(updated);
      const paymentRequest=paymentStore.add({...payment,amount:amount/100,targetId:Number(id),targetStore:store,createdAt:new Date().toISOString()});
      paymentRequest.onsuccess=()=>{paymentId=paymentRequest.result};
    };
    tx.oncomplete=()=>resolve(paymentId);
    tx.onerror=()=>reject(tx.error||new Error('Payment transaction failed.'));
    tx.onabort=()=>reject(new Error('Payment was not saved. The balance may have changed; refresh and try again.'));
  });
}

function reversePaymentAtomic(paymentId,reason){
 return new Promise((resolve,reject)=>{
  const tx=db.transaction(['payments','renewals','purchases'],'readwrite');
  const paymentStore=tx.objectStore('payments');let reversalId;
  const req=paymentStore.get(Number(paymentId));
  req.onsuccess=()=>{
   const original=req.result;
   if(!original||original.entryType==='reversal'){tx.abort();return;}
   const allReq=paymentStore.getAll();
   allReq.onsuccess=()=>{
    const already=allReq.result.some(x=>x.entryType==='reversal'&&Number(x.reversalOf)===Number(paymentId));
    if(already){tx.abort();return;}
    const store=original.targetStore;
    if(!['renewals','purchases'].includes(store)||((store==='renewals')!==(original.direction==='in'))){tx.abort();return;}
    const targetStore=tx.objectStore(store),targetReq=targetStore.get(Number(original.targetId));
    targetReq.onsuccess=()=>{
     const row=targetReq.result,amount=toCents(original.amount);
     if(!row||!Number.isSafeInteger(amount)||amount<=0){tx.abort();return;}
     const incoming=original.direction==='in',paid=toCents((incoming?row.clientPaid:row.paidAmount)||0);
     if(!Number.isSafeInteger(paid)||paid<amount){tx.abort();return;}
     const next=paid-amount, total=toCents(incoming?row.sellingPrice:row.amount);
     if(incoming){row.clientPaid=next/100;row.clientPaymentStatus=next===0?'Outstanding':next>=total?'Paid':'Partially Paid';}
     else{row.paidAmount=next/100;row.vendorPaymentStatus=next===0?'Outstanding':next>=total?'Paid':'Partially Paid';}
     targetStore.put(row);
     const reverse=paymentStore.add({entryType:'reversal',reversalOf:Number(paymentId),direction:incoming?'out':'in',originalDirection:original.direction,targetStore:store,targetId:Number(original.targetId),date:localDateISO(),amount:amount/100,party:original.party||'',reference:`Reversal of payment #${paymentId}`,notes:String(reason||'Payment reversal').trim(),createdAt:new Date().toISOString()});
     reverse.onsuccess=()=>{reversalId=reverse.result};
    };
   };
  };
  tx.oncomplete=()=>resolve(reversalId);
  tx.onerror=()=>reject(tx.error||new Error('Payment reversal transaction failed.'));
  tx.onabort=()=>reject(new Error('Reversal was not applied. The payment may already be reversed or the linked balance may have changed. Refresh and review the payment history.'));
 });
}

function localDateISO(){const d=new Date();const offset=d.getTimezoneOffset()*60000;return new Date(d.getTime()-offset).toISOString().slice(0,10)}
function createFinancialRecordWithOpeningPayment(store,data){
  if(!['renewals','purchases'].includes(store)) return Promise.reject(new Error('Unsupported financial record type.'));
  const incoming=store==='renewals';
  const total=toCents(incoming?data.sellingPrice:data.amount);
  const paid=toCents((incoming?data.clientPaid:data.paidAmount)||0);
  if(!Number.isSafeInteger(total)||total<=0||!Number.isSafeInteger(paid)||paid<0||paid>total) return Promise.reject(new Error('Enter a valid record total greater than zero. The opening payment must be zero or more and cannot exceed the total.'));
  if(incoming){const cost=toCents(data.purchaseCost||0),partnerCost=toCents(data.partnerCost||0);if(!Number.isSafeInteger(cost)||cost<0)return Promise.reject(new Error('Enter a valid vendor purchase cost.'));if(!Number.isSafeInteger(partnerCost)||partnerCost<0)return Promise.reject(new Error('Enter a valid partner share cost.'));}
  const normalized={...data};
  if(incoming){normalized.sellingPrice=total/100;normalized.purchaseCost=Number(data.purchaseCost||0);normalized.partnerName=String(data.partnerName||'').trim();normalized.partnerCost=Number(data.partnerCost||0);normalized.clientPaid=paid/100;normalized.clientPaymentStatus=paid===0?'Outstanding':paid===total?'Paid':'Partially Paid';}
  else {normalized.amount=total/100;normalized.paidAmount=paid/100;normalized.vendorPaymentStatus=paid===0?'Outstanding':paid===total?'Paid':'Partially Paid';}
  return new Promise((resolve,reject)=>{
    const tx=db.transaction([store,'payments'],'readwrite');
    const recordRequest=tx.objectStore(store).add(normalized);
    let recordId;
    recordRequest.onsuccess=()=>{
      recordId=recordRequest.result;
      if(paid===0)return;
      const date=(incoming?data.clientPaymentDate:data.vendorPaymentDate)||localDateISO();
      const party=incoming?(data.clientName||'Client'):(data.vendorName||'Vendor');
      const reference=incoming?(data.serviceName||'Opening client receipt'):(data.invoiceNo||'Opening vendor payment');
      tx.objectStore('payments').add({direction:incoming?'in':'out',targetStore:store,targetId:recordId,date,amount:paid/100,party,reference,notes:'Opening payment recorded when the financial record was created.',createdAt:new Date().toISOString()});
    };
    tx.oncomplete=()=>resolve(recordId);
    tx.onerror=()=>reject(tx.error||new Error('Record and opening payment could not be saved.'));
    tx.onabort=()=>reject(new Error('Record and opening payment were not saved. Please check the amounts and try again.'));
  });
}
function toCents(value){
  const n=Number(value);
  if(!Number.isFinite(n)) return NaN;
  return Math.round((n+Number.EPSILON)*100);
}
function remove(store,id){return new Promise((resolve,reject)=>{const tx=db.transaction(store,'readwrite');tx.objectStore(store).delete(Number(id));tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error||new Error('Delete transaction failed.'));tx.onabort=()=>reject(tx.error||new Error('Delete transaction was cancelled.'))})}
async function enterCRM(membership){
  $('#pin-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#mobile-nav').classList.remove('hidden');
  $('#auth-user-label').textContent = membership ? `${membership.email} · ${membership.role}` : '';
  await openDB();
  render();
}
function showAuthError(error){$('#pin-error').textContent=error?.message||'Sign-in failed. Please try again.';}
$('#auth-form').addEventListener('submit',async e=>{
  e.preventDefault();
  const button=$('#auth-submit');
  button.disabled=true;button.textContent='Signing in…';$('#pin-error').textContent='';
  try{const result=await window.SKAuth.signIn($('#auth-email').value,$('#auth-password').value);await enterCRM(result.membership);}
  catch(error){showAuthError(error);}
  finally{button.disabled=false;button.textContent='Sign in securely';}
});
$('#sign-out').addEventListener('click',async()=>{
  const button=$('#sign-out');button.disabled=true;
  try{await window.SKAuth.signOut();$('#app').classList.add('hidden');$('#mobile-nav').classList.add('hidden');$('#pin-screen').classList.remove('hidden');$('#auth-password').value='';$('#pin-error').textContent='You have been signed out.';}
  catch(error){alert('Sign out failed: '+error.message);}
  finally{button.disabled=false;}
});
(async()=>{
  try{const membership=await window.SKAuth.restoreSession();if(membership)await enterCRM(membership);}
  catch(error){showAuthError(error);}
  try{window.SKAuth.onAuthStateChange(()=>{if(!$('#app').classList.contains('hidden')){$('#app').classList.add('hidden');$('#mobile-nav').classList.add('hidden');$('#pin-screen').classList.remove('hidden');}});}catch(subscriptionError){showAuthError(subscriptionError);}
})();
$('#today').textContent=new Intl.DateTimeFormat('en-IN',{dateStyle:'medium'}).format(new Date());
$('#mobile-menu').onclick=()=>$('.sidebar').classList.toggle('open');
$('#mobile-nav').addEventListener('click',e=>{const b=e.target.closest('[data-page]');if(b)go(b.dataset.page)});
$('#nav').addEventListener('click',e=>{const b=e.target.closest('[data-page]');if(b)go(b.dataset.page)});
document.querySelectorAll('.sidebar>[data-page]').forEach(b=>b.onclick=()=>go(b.dataset.page));
document.addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&e.target.matches('[data-widget]')){e.preventDefault();e.target.click();}});
document.addEventListener('click',e=>{const widget=e.target.closest('[data-widget]');if(!widget)return;const routes={clients:['clients','all'],pendingRenewals:['clients','transitionPending'],services:['services','active'],receivables:['finance','receivables'],payables:['finance','payables'],renewals:['renewals','upcoming30'],received:['finance','received'],vendorPayments:['finance','vendorPayments'],expenses:['expenses','recentExpenses'],tallyAll:['renewals','tallyAll'],tallyShared:['renewals','tallyShared'],tallyDedicated:['renewals','tallyDedicated']};const route=routes[widget.dataset.widget];if(route)goFromDashboard(route[0],route[1]);});
function go(page){currentPage=page;dashboardIntent=null;document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page===page));$('.sidebar').classList.remove('open');render()}
function goFromDashboard(page,intent){currentPage=page;dashboardIntent=intent;document.querySelectorAll('[data-page]').forEach(b=>b.classList.toggle('active',b.dataset.page===page));$('.sidebar').classList.remove('open');render()}
const titles={dashboard:['Overview','Business overview'],clients:['Clients','Client management'],services:['Services','Service catalogue'],renewals:['Renewals','Renewal management'],vendors:['Vendors','Vendor management'],finance:['Financials','Financial management'],partners:['Partners','Partner management'],expenses:['Expenses','Expense management'],profitability:['Profit & Analytics','Business profitability and performance'],reports:['Reports','Reports & analytics'],data:['Data & Backup','Data management'],settings:['Settings','Application settings']};
async function render(){if(currentPage==='finance'){await renderCloudFinance();return;}if(currentPage==='expenses'){await renderCloudExpenses();return;}if(currentPage==='profitability'){await renderProfitability();return;}const [clients,services,renewals,vendors,purchases,payments,partners,expenses]=await Promise.all(STORES.map(all));$('#page-crumb').textContent=titles[currentPage][0];$('#page-title').textContent=titles[currentPage][1];const root=$('#content');if(currentPage==='reports'){await renderCloudReports(root,expenses);return;}if(currentPage==='clients'){await renderCloudClients(root);return;}if(currentPage==='vendors'){await renderCloudVendors(root);return;}if(currentPage==='services'){await renderCloudServices(root);return;}if(currentPage==='renewals'){await renderCloudRenewals(root);return;}if(currentPage==='partners'){await renderCloudPartners(root);return;}if(currentPage==='finance'&&dashboardIntent){renderFinanceDashboardIntent(root,{renewals,purchases,payments});return;}if(currentPage==='expenses'&&dashboardIntent==='recentExpenses'){const sorted=[...expenses].sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')));root.innerHTML=`<div class="page-intro"><div><h3>Expenses</h3><p>Dashboard view: newest expense records first.</p><button class="text-action" id="clear-widget-filter">Clear dashboard sorting</button></div><div class="actions"><button class="primary" data-add="expenses">＋ Add expense</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="table-search" placeholder="Search expenses..."><span class="badge">${sorted.length} records</span></div><div id="table-holder">${miniTable(sorted,['date','category','description','amount','status'],'expenses')}</div></div>`;$('#clear-widget-filter').onclick=()=>{dashboardIntent=null;render()};wirePage();return;}let cloudClients=[],cloudClientsError=null,cloudRenewals=[],cloudRenewalsError=null,cloudExpenses=[],cloudDashboardError=null,cloudServices=services,cloudPurchases=[],cloudPayments=[],cloudSales=[],dashboardRenewals=[];if(currentPage==='dashboard'){try{const [clientRows,renewalRows,balances,paymentRows,expenseRows,serviceRows,salesRows,salePaymentRows]=await Promise.all([window.SKClients.list(),window.SKRenewals.list(),window.SKFinance.listBalances(),window.SKFinance.listPayments(),window.SKExpenses.list(),window.SKMasters.listServices(),window.SKSales.list(),window.SKSales.listPayments()]);cloudClients=clientRows;cloudRenewals=renewalRows;cloudExpenses=expenseRows.map(x=>({date:x.expense_date,amount:Number(x.amount||0),category:x.category,description:x.description,status:x.status}));cloudServices=serviceRows;cloudPurchases=(balances.purchases||[]).map(x=>({amount:Number(x.amount||0),paidAmount:Number(x.paid_amount||0)}));cloudPayments=[...paymentRows.map(x=>({direction:x.direction,entryType:x.entry_type==='reversal'?'reversal':'payment',originalDirection:x.entry_type==='reversal'?(x.direction==='in'?'out':'in'):x.direction,amount:Number(x.amount||0)})),...salePaymentRows.map(x=>({direction:x.direction,entryType:x.entry_type==='reversal'?'reversal':'payment',originalDirection:x.direction,amount:Number(x.amount||0)}))];cloudSales=salesRows||[];const renewalBalances=new Map((balances.renewals||[]).map(x=>[String(x.id),x]));const clientStages=new Map(clientRows.map(c=>[String(c.id),c.transition_status||null]));dashboardRenewals=cloudRenewals.map(r=>{const b=renewalBalances.get(String(r.id))||{};return {clientId:r.client_id,transitionStatus:clientStages.get(String(r.client_id))||null,clientName:r.client_name,serviceName:r.service_name,renewalDate:r.renewal_date,userCount:Number(r.user_count||1),billingCycle:r.billing_cycle,serviceStartDate:r.service_start_date,serviceEndDate:r.service_end_date,sellingPrice:Number(r.selling_price||0),clientPaid:Number(b.client_paid||0),partnerName:r.partner?.partners?.name||'',partnerCost:Number(r.partner?.amount||0)}});}catch(error){cloudClientsError=error.message||'Cloud data could not be loaded.';cloudRenewalsError=cloudClientsError;cloudDashboardError=cloudClientsError;}}const pages={dashboard:()=>dashboard({clients,services:cloudServices,renewals:cloudRenewals.length?dashboardRenewals:[],vendors,purchases:cloudPurchases,payments:cloudPayments,oneTimeSales:cloudSales,partners,expenses:cloudExpenses,cloudClients,cloudClientsError,cloudRenewalsError,cloudDashboardError}),renewals:()=>tablePage('renewals','Renewals','Track each client service renewal independently.',renewals,['clientName','serviceName','renewalDate','sellingPrice','purchaseCost','partnerName','partnerCost','clientPaymentStatus']),finance:()=>financePage({clients,renewals,purchases,payments,expenses}),partners:()=>tablePage('partners','Partners','Manage partner share rules and payment records.',partners,['name','shareType','shareValue','status']),expenses:()=>tablePage('expenses','Expenses','Record operating and renewal-related expenses.',expenses,['date','category','description','amount','status']),reports:()=>reportsPage({clients,renewals,purchases,payments,expenses}),data:()=>dataPage(),settings:()=>settingsPage()};root.innerHTML=pages[currentPage]();wirePage(); }

function renderFinanceDashboardIntent(root,data){
 const intent=dashboardIntent;let title='',description='',rows=[],html='';
 if(intent==='receivables'){
  title='Outstanding client receivables';description='Renewals with unpaid client billing, ordered by highest outstanding balance first.';
  rows=data.renewals.map(r=>({...r,_outstanding:Math.max(0,Number(r.sellingPrice||0)-Number(r.clientPaid||0))})).filter(r=>r._outstanding>0).sort((a,b)=>b._outstanding-a._outstanding);
  html=rows.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>CLIENT</th><th>SERVICE</th><th>RENEWAL DATE</th><th>BILLED</th><th>RECEIVED</th><th>OUTSTANDING</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.clientName||'—')}</td><td>${esc(r.serviceName||'—')}</td><td>${esc(r.renewalDate||'—')}</td><td>${money(r.sellingPrice)}</td><td>${money(r.clientPaid)}</td><td><strong>${money(r._outstanding)}</strong></td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No outstanding client receivables in the current financial records.</div>';
 }else if(intent==='payables'){
  title='Outstanding vendor payables';description='Purchase records with unpaid vendor balances, ordered by highest outstanding balance first.';
  rows=data.purchases.map(r=>({...r,_outstanding:Math.max(0,Number(r.amount||0)-Number(r.paidAmount||0))})).filter(r=>r._outstanding>0).sort((a,b)=>b._outstanding-a._outstanding);
  html=rows.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>VENDOR</th><th>INVOICE</th><th>DATE</th><th>INVOICED</th><th>PAID</th><th>OUTSTANDING</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.vendorName||'—')}</td><td>${esc(r.invoiceNo||'—')}</td><td>${esc(r.date||'—')}</td><td>${money(r.amount)}</td><td>${money(r.paidAmount)}</td><td><strong>${money(r._outstanding)}</strong></td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No outstanding vendor payables in the current financial records.</div>';
 }else{
  const direction=intent==='received'?'in':'out';title=direction==='in'?'Client payments received':'Vendor payments made';description='Matching payment entries, newest first.';
  rows=data.payments.filter(p=>(p.entryType==='reversal'?p.originalDirection:p.direction)===direction).sort((a,b)=>String(b.date||b.createdAt||'').localeCompare(String(a.date||a.createdAt||'')));
  html=paymentHistoryTable(rows);
 }
 root.innerHTML=`<div class="page-intro"><div><h3>${title}</h3><p>${description}</p><button type="button" class="text-action" id="clear-widget-filter">Clear dashboard filter and show normal view</button></div></div><div class="panel">${html}</div>`;
 $('#clear-widget-filter').onclick=()=>{dashboardIntent=null;render()};
}

async function renderCloudPartners(root){
 root.innerHTML='<div class="page-intro"><div><h3>Partners</h3><p>Loading workspace partners from Supabase…</p></div></div>';
 try{const [rows,partnerFinance]=await Promise.all([window.SKPartners.list(),window.SKFinance.listPartnerFinance()]);const draw=list=>{const holder=$('#cloud-partner-table');holder.innerHTML=list.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>NAME</th><th>SHARE TYPE</th><th>SHARE VALUE</th><th>STATUS</th><th>MANAGE</th></tr></thead><tbody>${list.map(r=>`<tr><td><strong>${esc(r.name)}</strong></td><td>${esc(r.share_type||'—')}</td><td>${r.share_value==null?'—':esc(r.share_value)+(r.share_type==='Percentage'?'%':'')}</td><td>${esc(r.status)}</td><td class="row-actions"><button class="secondary small" data-cloud-partner-edit="${esc(r.id)}">Edit</button> <button class="danger small" data-cloud-partner-delete="${esc(r.id)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No cloud partners yet. Add a partner to use it on renewals.</div>';holder.querySelectorAll('[data-cloud-partner-edit]').forEach(b=>b.onclick=()=>openCloudPartner(rows.find(x=>x.id===b.dataset.cloudPartnerEdit)));holder.querySelectorAll('[data-cloud-partner-delete]').forEach(b=>b.onclick=async()=>{const r=rows.find(x=>x.id===b.dataset.cloudPartnerDelete);if(!r||!confirm(`Delete partner ${r.name}? Linked renewal partner costs must be cleared first.`))return;try{await window.SKPartners.remove(r.id);await renderCloudPartners(root);}catch(e){alert(e.message)}})};
 root.innerHTML=`<div class="page-intro"><div><h3>Partners</h3><p>Partner records, renewal-linked share costs and payment history.</p></div><div class="actions"><button class="primary" id="cloud-partner-add">＋ Add partner</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="cloud-partner-search" placeholder="Search partners…"><span class="badge">${rows.length} cloud records</span></div><div id="cloud-partner-table"></div></div><section class="panel"><div class="panel-head"><div><h3>Partner payable & payment history</h3><p>Renewal-level partner costs, amounts paid, outstanding balances and payment entries.</p></div></div>${partnerFinance.balances.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>PARTNER</th><th>CLIENT / SERVICE</th><th>RENEWAL DATE</th><th>SHARE DUE</th><th>PAID</th><th>OUTSTANDING</th></tr></thead><tbody>${partnerFinance.balances.map(x=>`<tr><td>${esc(x.partner_name)}</td><td>${esc(x.client_name)} / ${esc(x.service_name||'—')}</td><td>${esc(x.renewal_date||'—')}</td><td>${money(x.cost_amount)}</td><td>${money(x.paid_amount)}</td><td>${money(x.amount_due)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No partner share costs have been assigned to renewals.</div>'}${partnerFinance.payments.length?`<h4 style="margin-top:18px">Payment transactions</h4><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>PARTNER</th><th>AMOUNT</th><th>REFERENCE</th><th>TYPE</th><th>NOTES</th></tr></thead><tbody>${partnerFinance.payments.map(p=>{const b=partnerFinance.balances.find(x=>x.partner_cost_id===p.partner_cost_id);return `<tr><td>${esc(p.payment_date)}</td><td>${esc(b?.partner_name||'Partner')}</td><td>${money(p.amount)}</td><td>${esc(p.reference||'—')}</td><td>${p.entry_type==='reversal'?'Reversal':'Payment'}</td><td>${esc(p.reversal_reason||p.notes||'—')}</td></tr>`}).join('')}</tbody></table></div>`:''}</section>`;draw(rows);$('#cloud-partner-add').onclick=()=>openCloudPartner(null);$('#cloud-partner-search').oninput=e=>{const q=e.target.value.toLowerCase();draw(rows.filter(r=>[r.name,r.share_type,r.status].some(v=>String(v||'').toLowerCase().includes(q))))};
 }catch(e){root.innerHTML=`<div class="page-intro"><div><h3>Partners</h3><p class="error-text">${esc(e.message||'Could not load cloud partners.')}</p></div><button class="secondary" id="partner-retry">Retry</button></div>`;$('#partner-retry').onclick=()=>renderCloudPartners(root)}
}
function openCloudPartner(record){const modal=document.createElement('div');modal.className='modal-backdrop';modal.innerHTML=`<div class="modal"><h3>${record?'Edit partner':'Add partner'}</h3><p>Partner details are saved to your authenticated SK Infoworks workspace.</p><form id="cloud-partner-form"><div class="form-grid"><div class="form-field"><label>Partner name *</label><input class="field" name="name" required value="${esc(record?.name||'')}"></div><div class="form-field"><label>Share type</label><select class="field" name="share_type"><option ${record?.share_type==='Fixed'?'selected':''}>Fixed</option><option ${record?.share_type==='Percentage'?'selected':''}>Percentage</option></select></div><div class="form-field"><label>Share value</label><input class="field" type="number" min="0" step="0.01" name="share_value" value="${esc(record?.share_value??0)}"></div><div class="form-field"><label>Status</label><select class="field" name="status"><option ${(!record||record.status==='Active')?'selected':''}>Active</option><option ${record?.status==='Inactive'?'selected':''}>Inactive</option></select></div></div><div class="modal-actions"><button type="button" class="secondary" id="cloud-partner-cancel">Cancel</button><button class="primary">${record?'Save changes':'Save to cloud'}</button></div></form></div>`;$('#modal-root').append(modal);$('#cloud-partner-cancel').onclick=()=>modal.remove();$('#cloud-partner-form').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));try{if(record)await window.SKPartners.update(record.id,d);else await window.SKPartners.create(d);modal.remove();await renderCloudPartners($('#content'));}catch(err){alert(err.message)}}}

async function renderCloudRenewals(root){
 root.innerHTML='<div class="page-intro"><div><h3>Recurring subscriptions</h3><p>Loading your workspace records…</p></div></div>';
 try{
  const [loadedRows,opts,oneTimeSales]=await Promise.all([window.SKRenewals.list(),window.SKRenewals.options(),window.SKSales.list()]);
  const today=localDateISO();
  const rows=[...loadedRows].sort((a,b)=>String(a.renewal_date||'').localeCompare(String(b.renewal_date||'')));
  const filtered=(dashboardIntent==='upcoming30'?rows.filter(r=>r.renewal_date&&r.renewal_date<=new Date(Date.now()+30*86400000).toISOString().slice(0,10)):dashboardIntent==='tallyAll'?rows.filter(r=>/tally/i.test(r.service_name||'')):dashboardIntent==='tallyShared'?rows.filter(r=>/tally/i.test(r.service_name||'')&&/shared/i.test(r.service_name||'')):dashboardIntent==='tallyDedicated'?rows.filter(r=>/tally/i.test(r.service_name||'')&&/dedicated/i.test(r.service_name||'')):rows).sort((a,b)=>String(a.renewal_date||'').localeCompare(String(b.renewal_date||''))||String(a.client_name||'').localeCompare(String(b.client_name||'')));
  const table=list=>list.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>CLIENT / SERVICE</th><th>START / END</th><th>RENEWAL DATE</th><th>USERS</th><th>CYCLE</th><th>CLIENT BILLING</th><th>VENDOR COST</th><th>PARTNER COST</th><th>MANAGE</th></tr></thead><tbody>${list.map(r=>`<tr><td><strong>${esc(r.client_name)}</strong><br><span class="muted">${esc(r.service_name)}${r.renewal_type==='additional_users'?' · Additional users':''}</span></td><td>${esc(r.service_start_date||'—')} / ${esc(r.service_end_date||'—')}</td><td>${esc(r.renewal_date||'—')}</td><td>${Number(r.user_count||1)}</td><td>${esc(r.billing_cycle||'—')}</td><td>${money(r.selling_price)}</td><td>${money(r.vendor_cost)}</td><td>${r.partner?money(r.partner.amount):'—'}</td><td class="row-actions"><button class="secondary small" data-cloud-renewal-edit="${esc(r.id)}">Edit</button> <button class="danger small" data-cloud-renewal-delete="${esc(r.id)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No recurring subscriptions found.</div>';
  root.innerHTML=`<div class="page-intro"><div><h3>Subscriptions &amp; one-time sales</h3><p>Manage recurring subscriptions and record or maintain one-time licence/product sales here. One-time sales never become subscriptions or enter renewal forecasts.</p></div><div class="renewal-entry-actions"><button class="primary" id="add-recurring-sale" type="button">＋ Recurring subscription</button><button class="secondary" id="add-additional-users" type="button">＋ Additional users</button><button class="secondary" id="add-one-time-sale-renewals" type="button">＋ One-time sale / licence</button></div></div>
  ${dashboardIntent==='upcoming30'?'<p class="filter-notice">Dashboard view: overdue and renewals due within 30 days, sorted earliest first. <button type="button" class="text-action" id="clear-widget-filter">Clear filter</button></p>':dashboardIntent==='tallyAll'||dashboardIntent==='tallyShared'||dashboardIntent==='tallyDedicated'?`<p class="filter-notice">Dashboard view: ${dashboardIntent==='tallyAll'?'all Tally on Cloud':dashboardIntent==='tallyShared'?'Tally on Cloud — Shared Server':'Tally on Cloud — Dedicated Server'} users. <button type="button" class="text-action" id="clear-widget-filter">Clear filter</button></p>`:''}
  <section class="panel"><div class="panel-head"><div><h3>Recurring subscriptions</h3><p>${rows.length} subscriptions · monthly, quarterly, half-yearly and yearly</p></div></div><div class="toolbar"><input class="search" id="cloud-renewal-search" placeholder="Search client, service or renewal date…"><span class="badge">${filtered.length} records</span></div><div id="cloud-renewal-table">${table(filtered)}</div></section>
  <section class="panel"><div class="panel-head"><div><h3>One-time sales &amp; licences</h3><p>${oneTimeSales.length} non-recurring sale${oneTimeSales.length===1?'':'s'} · Manage sale details here; record client receipts and vendor payments under Financials.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>SALE DATE</th><th>CLIENT</th><th>PRODUCT / LICENCE</th><th>VENDOR</th><th>QUANTITY</th><th>SALE</th><th>PURCHASE COST</th><th>MANAGE</th></tr></thead><tbody>${oneTimeSales.map(x=>`<tr><td>${esc(x.sale_date||'—')}</td><td>${esc(x.clients?.name||'—')}</td><td>${esc(x.product_name||'Licence')}</td><td>${esc(x.vendors?.name||'—')}</td><td>${Number(x.quantity||1)}</td><td>${money(x.sale_amount)}</td><td>${money(x.cost_amount)}</td><td class="row-actions"><button class="secondary small" data-renewal-sale-edit="${esc(x.id)}">Edit</button> <button class="danger small" data-renewal-sale-delete="${esc(x.id)}">Delete</button></td></tr>`).join('')||'<tr><td colspan="8" class="table-empty">No one-time sales recorded yet. Use “＋ One-time sale / licence” above to add the first sale.</td></tr>'}</tbody></table></div></section>
`;
  const tableHolder=$('#cloud-renewal-table');
  const draw=list=>{tableHolder.innerHTML=table(list);wireRenewalRows(list,loadedRows,opts,root)};
  function wireRenewalRows(list,all,options,container){
   tableHolder.querySelectorAll('[data-cloud-renewal-edit]').forEach(b=>b.onclick=()=>openCloudRenewal(all.find(x=>x.id===b.dataset.cloudRenewalEdit),options));
   tableHolder.querySelectorAll('[data-cloud-renewal-delete]').forEach(b=>b.onclick=async()=>{const r=all.find(x=>x.id===b.dataset.cloudRenewalDelete);if(!r||!confirm(`Delete subscription for ${r.client_name} — ${r.service_name}? This is allowed only when no payment history exists.`))return;try{await window.SKRenewals.remove(r.id);await renderCloudRenewals(container);}catch(e){alert(e.message)}});
  }
  wireRenewalRows(filtered,rows,opts,root);
  $('#add-recurring-sale').onclick=()=>openCloudRenewal(null,opts);
  $('#add-additional-users').onclick=()=>openAdditionalUsersRenewal(rows,opts,root);
  $('#add-one-time-sale-renewals').onclick=()=>startOneTimeSaleEntry(()=>renderCloudRenewals(root),$('#add-one-time-sale-renewals'));
  root.querySelectorAll('[data-renewal-sale-edit]').forEach(b=>b.onclick=async()=>{const sale=oneTimeSales.find(x=>String(x.id)===String(b.dataset.renewalSaleEdit));if(!sale)return;try{const saleOpts=await window.SKSales.options();openOneTimeSale(saleOpts,()=>renderCloudRenewals(root),sale);}catch(e){alert(e.message||'Could not open sale details.');}});
  root.querySelectorAll('[data-renewal-sale-delete]').forEach(b=>b.onclick=async()=>{const sale=oneTimeSales.find(x=>String(x.id)===String(b.dataset.renewalSaleDelete));if(!sale)return;if(!confirm(`Delete the one-time sale “${sale.product_name}” for ${sale.clients?.name||'this client'}? This cannot be undone. Any sale with payment-ledger history is protected from deletion to preserve the audit trail.`))return;b.disabled=true;try{await window.SKSales.remove(sale.id);await renderCloudRenewals(root);}catch(e){alert(e.message||'Sale could not be deleted.');b.disabled=false;}});
  $('#cloud-renewal-search').oninput=e=>{const q=e.target.value.toLowerCase();draw(filtered.filter(r=>[r.client_name,r.service_name,r.renewal_date,r.billing_cycle].some(v=>String(v||'').toLowerCase().includes(q))))};
  if($('#clear-widget-filter'))$('#clear-widget-filter').onclick=()=>{dashboardIntent=null;renderCloudRenewals(root)};
 }catch(e){root.innerHTML=`<div class="page-intro"><div><h3>Subscriptions & sales</h3><p class="error-text">${esc(e.message||'Could not load cloud records.')}</p></div><button class="secondary" id="renewal-retry">Retry</button></div>`;$('#renewal-retry').onclick=()=>renderCloudRenewals(root)}
}
function renewalMonthlyRate(record, unitField, totalField, months){
 if(!record)return 0;
 const users=Math.max(1,Number(record.user_count||1));
 const stored=Number(record[unitField]||0);
 const total=Number(record[totalField]||0);
 if(!stored||!total)return stored;
 const close=(a,b)=>Math.abs(a-b)<0.02;
 // Older migration backfilled subscription totals per user into fields now labelled monthly rates.
 // Detect that legacy shape and convert it for display; saving then normalizes the stored rate.
 if(close(stored*users*months,total))return stored;
 if(close(stored*users,total))return stored/months;
 return stored;
}
function openCloudRenewal(record,opts,onSaved){
 const selectedClientId=record?.client_id||opts.selectedClientId||'';
 const option=(items,selected,placeholder)=>`<option value="">${placeholder}</option>`+items.filter(x=>x.status!=='Inactive').map(x=>`<option value="${esc(x.id)}" ${x.id===selected?'selected':''}>${esc(x.name)}</option>`).join('');
 const modal=document.createElement('div');modal.className='modal-backdrop';
 modal.innerHTML=`<div class="modal"><h3>${record?'Edit cloud renewal':'Add cloud renewal'}</h3><p>Saved directly to your authenticated SK Infoworks Supabase workspace. Existing payments are protected.</p><form id="cloud-renewal-form"><div class="form-grid">
 <input type="hidden" name="renewal_type" value="${esc(record?.renewal_type||'subscription')}"><input type="hidden" name="parent_renewal_id" value="${esc(record?.parent_renewal_id||'')}"><input type="hidden" name="additional_user_billing_mode" value="${esc(record?.additional_user_billing_mode||'')}"><div class="form-field"><label>Client *</label><select class="field" name="client_id" required>${option(opts.clients,selectedClientId,'Select client')}</select></div>
 <div class="form-field"><label>Service *</label><select class="field" name="service_id" required>${option(opts.services,record?.service_id,'Select service')}</select></div>
 <div class="form-field"><label>Renewal date *</label><input class="field" type="date" name="renewal_date" required value="${esc(record?.renewal_date||localDateISO())}"></div>
 <div class="form-field"><label>Subscription start date</label><input class="field" type="date" name="service_start_date" value="${esc(record?.service_start_date||'')}"></div>
 <div class="form-field"><label>Subscription end date</label><input class="field" type="date" name="service_end_date" value="${esc(record?.service_end_date||'')}"></div>
 <div class="form-field"><label>Number of users *</label><input class="field" type="number" min="1" step="1" name="user_count" required value="${esc(record?.user_count??1)}"></div>
 <div class="form-field"><label>Billing cycle</label><select class="field" name="billing_cycle">${['Monthly','Quarterly','Half-yearly','Yearly','Custom','Other'].map(x=>`<option ${x===(record?.billing_cycle||'Monthly')?'selected':''}>${x}</option>`).join('')}</select></div>
 <div class="form-field" id="custom-duration-field" style="display:${record?.billing_cycle==='Custom'?'block':'none'}"><label>Custom duration (months) *</label><input class="field" type="number" min="1" max="120" step="1" name="subscription_months" value="${esc(record?.subscription_months||1)}"></div>
 <div class="form-field"><label>Client price per user / month (₹) *</label><input class="field" type="number" min="0" step="0.01" name="client_per_user_price" required value="${esc(record?renewalMonthlyRate(record,'client_per_user_price','selling_price',({Monthly:1,Quarterly:3,'Half-yearly':6,Yearly:12,Custom:Number(record.subscription_months||1),Other:1})[record.billing_cycle]||1):0)}"></div>
 <div class="form-field"><label>Vendor cost per user / month (₹)</label><input class="field" type="number" min="0" step="0.01" name="vendor_per_user_price" value="${esc(record?renewalMonthlyRate(record,'vendor_per_user_price','vendor_cost',record.billing_cycle==='Yearly'?11:(({Monthly:1,Quarterly:3,'Half-yearly':6,Custom:Number(record.subscription_months||1),Other:1})[record.billing_cycle]||1)):0)}"></div>
 <div class="form-field"><label>One-time installation charge to client (₹)</label><input class="field" type="number" min="0" step="0.01" name="installation_charge" value="${esc(record?.installation_charge??0)}"></div>
 <div class="form-field"><label>One-time installation cost (₹)</label><input class="field" type="number" min="0" step="0.01" name="installation_cost" value="${esc(record?.installation_cost??0)}"></div>
 <div class="form-field" style="grid-column:1/-1"><small class="muted">Prices are monthly per-user rates. Client total = users × monthly rate × subscription months. Yearly vendor cost automatically uses 11 months (one free vendor month). Installation remains a separate one-time amount.</small></div>
 <div class="form-field"><label>Vendor (optional)</label><select class="field" name="vendor_id">${option(opts.vendors,record?.vendor_id,'No vendor selected')}</select></div>
 <div class="form-field"><label>Vendor reference / invoice</label><input class="field" name="vendor_reference" value="${esc(record?.vendor_reference||'')}"></div>
 <div class="form-field"><label>Partner share (optional)</label><select class="field" name="partner_id">${option(opts.partners,record?.partner?.partner_id,'No partner share')}</select></div>
 <div class="form-field"><label>Partner cost for this renewal (₹)</label><input class="field" type="number" min="0" step="0.01" name="partner_amount" value="${esc(record?.partner?.amount??0)}"></div>
 <div class="form-field" style="grid-column:1/-1"><label>Notes</label><textarea class="field" name="notes">${esc(record?.notes||'')}</textarea></div>
 </div><div class="modal-actions"><button type="button" class="secondary" id="cloud-renewal-cancel">Cancel</button><button class="primary">${record?'Save changes':'Save to cloud'}</button></div></form></div>`;
 $('#modal-root').append(modal);$('#cloud-renewal-cancel').onclick=()=>modal.remove();
 const cycleSelect=modal.querySelector('[name="billing_cycle"]'),customField=modal.querySelector('#custom-duration-field'),customInput=modal.querySelector('[name="subscription_months"]'),startInput=modal.querySelector('[name="service_start_date"]'),endInput=modal.querySelector('[name="service_end_date"]');const updateCustomEnd=()=>{if(cycleSelect.value!=='Custom'||!startInput.value||!Number.isInteger(Number(customInput.value))||Number(customInput.value)<1)return;const [y,m,d]=startInput.value.split('-').map(Number),dt=new Date(Date.UTC(y,m-1,1));dt.setUTCMonth(dt.getUTCMonth()+Number(customInput.value));const lastDay=new Date(Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()+1,0)).getUTCDate();dt.setUTCDate(Math.min(d,lastDay));dt.setUTCDate(dt.getUTCDate()-1);endInput.value=dt.toISOString().slice(0,10);};cycleSelect.onchange=()=>{customField.style.display=cycleSelect.value==='Custom'?'block':'none';customInput.required=cycleSelect.value==='Custom';updateCustomEnd();};customInput.oninput=updateCustomEnd;startInput.onchange=updateCustomEnd;
 $('#cloud-renewal-form').onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));try{if(record)await window.SKRenewals.update(record.id,data);else await window.SKRenewals.create(data);modal.remove();if(typeof onSaved==='function')await onSaved();else await renderCloudRenewals($('#content'));}catch(err){alert(err.message||'Renewal could not be saved.')}};
}


function openAdditionalUsersRenewal(rows,opts,root){
 const eligible=rows.filter(r=>r.service_start_date&&r.service_end_date&&r.service_end_date>=localDateISO());
 if(!eligible.length){alert('No active subscription with recorded start and end dates is available. Add or correct the existing subscription dates first.');return;}
 const modal=document.createElement('div');modal.className='modal-backdrop';
 const opt=eligible.map(r=>`<option value="${esc(r.id)}">${esc(r.client_name)} — ${esc(r.service_name)} (${esc(r.service_start_date)} to ${esc(r.service_end_date)}, ${Number(r.user_count||1)} users)</option>`).join('');
 modal.innerHTML=`<div class="modal"><h3>Record additional users</h3><p>This creates a separate linked renewal line. The original subscription and its payment history are not overwritten.</p><form id="additional-users-form"><div class="form-grid">
 <div class="form-field" style="grid-column:1/-1"><label>Existing subscription *</label><select class="field" name="parent_renewal_id" required><option value="">Select subscription</option>${opt}</select></div>
 <div class="form-field"><label>Billing method *</label><select class="field" name="additional_user_billing_mode"><option value="co_term">Match existing expiry date</option><option value="independent">Independent custom duration</option></select></div>
 <div class="form-field"><label>Additional users *</label><input class="field" name="user_count" type="number" min="1" step="1" value="1" required></div>
 <div class="form-field"><label>Additional users start date *</label><input class="field" name="service_start_date" type="date" value="${localDateISO()}" required></div>
 <div class="form-field" id="addon-end-field"><label>End date</label><input class="field" name="service_end_date" type="date" readonly></div>
 <div class="form-field" id="addon-duration-field" style="display:none"><label>Independent duration (months) *</label><input class="field" name="subscription_months" type="number" min="1" max="120" step="1" value="1"></div>
 <div class="form-field"><label>Client price per user / month (₹) *</label><input class="field" name="client_per_user_price" type="number" min="0" step="0.01" required value="0"></div>
 <div class="form-field"><label>Vendor cost per user / month (₹)</label><input class="field" name="vendor_per_user_price" type="number" min="0" step="0.01" value="0"></div>
 <div class="form-field"><label>Renewal / billing date *</label><input class="field" name="renewal_date" type="date" value="${localDateISO()}" required></div>
 <div class="form-field"><label>Vendor (optional)</label><select class="field" name="vendor_id"><option value="">No vendor selected</option>${opts.vendors.map(v=>`<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('')}</select></div>
 <div class="form-field" style="grid-column:1/-1"><label>Notes</label><textarea class="field" name="notes" placeholder="Reason, client approval or quotation reference"></textarea></div>
 </div><p class="muted">This records only the additional-user charge and cost. It does not create a payment. Existing subscription dates, user count and totals remain unchanged.</p><div class="modal-actions"><button type="button" class="secondary" id="addon-cancel">Cancel</button><button class="primary" type="submit">Save additional users</button></div></form></div>`;
 $('#modal-root').append(modal);const form=modal.querySelector('form'),parent= form.elements.parent_renewal_id,mode=form.elements.additional_user_billing_mode,start=form.elements.service_start_date,end=form.elements.service_end_date,duration=form.elements.subscription_months;
 const addMonths=(isoDate,n)=>{const [y,m,d]=isoDate.split('-').map(Number),dt=new Date(Date.UTC(y,m-1,1));dt.setUTCMonth(dt.getUTCMonth()+n);const last=new Date(Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()+1,0)).getUTCDate();dt.setUTCDate(Math.min(d,last));dt.setUTCDate(dt.getUTCDate()-1);return dt.toISOString().slice(0,10)};
 const monthDiff=(a,b)=>{const [ay,am]=a.split('-').map(Number),[by,bm]=b.split('-').map(Number);return (by-ay)*12+(bm-am)+1};
 const sync=()=>{const r=eligible.find(x=>String(x.id)===String(parent.value));const independent=mode.value==='independent';modal.querySelector('#addon-duration-field').style.display=independent?'block':'none';duration.required=independent;end.readOnly=!independent;if(!r||!start.value)return;if(independent){end.value=addMonths(start.value,Number(duration.value||1));}else end.value=r.service_end_date;};
 parent.onchange=()=>{const r=eligible.find(x=>String(x.id)===String(parent.value));if(r){form.elements.client_per_user_price.value=renewalMonthlyRate(r,'client_per_user_price','selling_price',Number(r.subscription_months||12));form.elements.vendor_per_user_price.value=renewalMonthlyRate(r,'vendor_per_user_price','vendor_cost',Number(r.subscription_months||12));form.elements.renewal_date.value=start.value||localDateISO();}sync();};
 mode.onchange=sync;start.onchange=sync;duration.oninput=sync;parent.selectedIndex=eligible.length?1:0;parent.dispatchEvent(new Event('change'));
 $('#addon-cancel').onclick=()=>modal.remove();form.onsubmit=async e=>{e.preventDefault();const r=eligible.find(x=>String(x.id)===String(parent.value));if(!r)return alert('Select an existing subscription.');const months=mode.value==='co_term'?monthDiff(start.value,r.service_end_date):Number(duration.value);if(!Number.isInteger(months)||months<1||months>120)return alert('The additional-user period must be between 1 and 120 months.');if(end.value<start.value)return alert('End date cannot be before the start date.');const data={client_id:r.client_id,service_id:r.service_id,parent_renewal_id:r.id,renewal_type:'additional_users',additional_user_billing_mode:mode.value,renewal_date:form.elements.renewal_date.value,service_start_date:start.value,service_end_date:end.value,billing_cycle:mode.value==='co_term'?'Custom':'Custom',subscription_months:months,user_count:form.elements.user_count.value,client_per_user_price:form.elements.client_per_user_price.value,vendor_per_user_price:form.elements.vendor_per_user_price.value,vendor_id:form.elements.vendor_id.value,notes:form.elements.notes.value};try{await window.SKRenewals.create(data);modal.remove();await renderCloudRenewals(root);}catch(err){alert(err.message||'Additional users could not be saved.')}};
}

function dashboard(d){
const received=sumPaymentDirection(d.payments,'in'),paid=sumPaymentDirection(d.payments,'out');
const clientDue=d.renewals.reduce((s,x)=>s+Math.max(0,Number(x.sellingPrice||0)-Number(x.clientPaid||0)),0)+(d.oneTimeSales||[]).reduce((s,x)=>s+Math.max(0,Number(x.sale_amount||0)-Number(x.amount_received||0)),0);
const vendorDue=d.purchases.reduce((s,x)=>s+Math.max(0,Number(x.amount||0)-Number(x.paidAmount||0)),0)+(d.oneTimeSales||[]).filter(x=>x.vendor_id).reduce((s,x)=>s+Math.max(0,Number(x.cost_amount||0)-Number(x.vendor_paid_amount||0)),0);
const now=new Date(),today=new Date(now.getFullYear(),now.getMonth(),now.getDate()),limit=new Date(today.getTime()+30*86400000);
const todayISO=localDateISO();const upcoming=d.renewals.filter(x=>x.renewalDate&&!['Not Renewing','Cancelled'].includes(x.transitionStatus)&&(!x.serviceEndDate||x.serviceEndDate>=todayISO)).map(x=>({...x,_date:new Date(x.renewalDate+'T00:00:00')})).filter(x=>x._date<=limit).sort((a,b)=>a._date-b._date);
const due=upcoming.length;
const tallyRows=d.renewals.filter(x=>/tally/i.test(x.serviceName||'')&&(!x.serviceStartDate||x.serviceStartDate<=localDateISO())&&(!x.serviceEndDate||x.serviceEndDate>=localDateISO()));
const cycleOrder=['Monthly','Quarterly','Half-yearly','Yearly'];
const tallyCycleRows=cycleOrder.map(c=>{const matches=tallyRows.filter(x=>String(x.billingCycle||'').toLowerCase()===c.toLowerCase());return `<tr><td>${c}</td><td>${matches.length}</td><td>${matches.reduce((n,x)=>n+Number(x.userCount||1),0)}</td></tr>`}).join('');
const dateLabel=new Intl.DateTimeFormat('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric'}).format(now);
const greeting=now.getHours()<12?'Good morning':now.getHours()<17?'Good afternoon':'Good evening';
const renewalRows=upcoming.slice(0,5).map(x=>{const days=Math.ceil((x._date-today)/86400000);const tone=days<0?'urgent':days<=7?'urgent':days<=30?'soon':'normal';return `<div class="renewal-row"><div class="renewal-main"><strong>${esc(x.clientName||'Client')}</strong><span>${esc(x.serviceName||'Service')} · ${x._date.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})}</span></div><span class="due-pill ${tone}">${days<0?`${Math.abs(days)} days overdue`:days===0?'Due today':`Due in ${days} days`}</span></div>`}).join('');
const activeClients=d.cloudClientsError?null:d.cloudClients.filter(x=>x.status==='Active').length;
 const cloudClientCount=d.cloudClientsError?'—':d.cloudClients.length;
 const recentCloudClients=d.cloudClientsError?`<div class="table-empty error">Cloud client summary unavailable: ${esc(d.cloudClientsError)}</div>`:miniTable([...d.cloudClients].sort((a,b)=>String(b.created_at||'').localeCompare(String(a.created_at||''))).slice(0,5),['name','company','phone','status']);
return `<section class="dashboard-hero"><div class="hero-brand"><div class="hero-mark">SK</div><div><strong>SK INFOWORKS</strong><span>BUSINESS CRM 2.0</span></div></div><div class="hero-date">${dateLabel}</div><h2>${greeting}. Here's your<br class="desktop-break"> business overview.</h2><p>Your operations, renewals and finances — all in one workspace.</p></section>
<div class="section-heading"><div><h3>Business overview</h3><p>Dashboard metrics and operational summaries are loaded from your authenticated Supabase workspace.</p>${d.cloudDashboardError?`<p class="error-text">Some cloud dashboard data could not be refreshed: ${esc(d.cloudDashboardError)}. Retry by refreshing the page.</p>`:''}</div><span class="live-label"><i></i> Client records synced</span></div>
<div class="cards dashboard-metrics">
${metric('Total clients',cloudClientCount,'♙','green','Supabase cloud records','clients')}${metric('Ongoing subscriptions',d.renewals.filter(x=>(!x.serviceStartDate||x.serviceStartDate<=localDateISO())&&(!x.serviceEndDate||x.serviceEndDate>=localDateISO())).length,'↻','green','Currently active client renewals','renewals')}
${metric('Tally on Cloud users',d.renewals.filter(x=>/tally/i.test(x.serviceName||'')&&(!x.serviceStartDate||x.serviceStartDate<=localDateISO())&&(!x.serviceEndDate||x.serviceEndDate>=localDateISO())).reduce((n,x)=>n+Number(x.userCount||1),0),'▤','','Recorded subscription users','tallyAll')}${metric('Tally shared users',d.renewals.filter(x=>/tally/i.test(x.serviceName||'')&&/shared/i.test(x.serviceName||'')&&(!x.serviceStartDate||x.serviceStartDate<=localDateISO())&&(!x.serviceEndDate||x.serviceEndDate>=localDateISO())).reduce((n,x)=>n+Number(x.userCount||1),0),'☁','','Shared-server subscription users','tallyShared')}${metric('Tally dedicated users',d.renewals.filter(x=>/tally/i.test(x.serviceName||'')&&/dedicated/i.test(x.serviceName||'')&&(!x.serviceStartDate||x.serviceStartDate<=localDateISO())&&(!x.serviceEndDate||x.serviceEndDate>=localDateISO())).reduce((n,x)=>n+Number(x.userCount||1),0),'▣','','Dedicated-server subscription users','tallyDedicated')}
${metric('Client receivables',money(clientDue),'↓','green','Outstanding from clients','receivables')}
${metric('Vendor payables',money(vendorDue),'↑','red','Outstanding to vendors','payables')}
${metric('Renewals in 30 days',due,'↻','amber','Upcoming / due','renewals')}${metric('Pending Renewals',d.cloudClientsError?'—':d.cloudClients.filter(x=>['Demo','Approval Pending','Processing/In Transit'].includes(x.transition_status)).length,'↻','amber','Customer transitions awaiting completion','pendingRenewals')}
${metric('Payments received',money(received),'₹','green','Recorded client collections','received')}
${metric('Vendor payments made',money(paid),'✓','','Recorded supplier payments','vendorPayments')}
${metric('Recorded expenses',money(d.expenses.reduce((s,x)=>s+Number(x.amount||0),0)),'−','','Operating expenses','expenses')}
</div>
<section class="panel"><div class="panel-head"><div><h3>Tally on Cloud subscription breakdown</h3><p>Current subscriptions based on recorded service dates. Dedicated Server-only services are not included.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>BILLING CYCLE</th><th>RENEWAL RECORDS</th><th>USERS</th></tr></thead><tbody>${tallyCycleRows}</tbody></table></div></section>
<div class="dashboard-grid"><section class="panel renewal-panel"><div class="panel-head"><div><h3>Renewal watch</h3><p>Upcoming service commitments</p></div><button class="text-action" data-go="renewals">View all <span>→</span></button></div>${d.cloudRenewalsError?`<div class="table-empty error">Cloud renewals unavailable: ${esc(d.cloudRenewalsError)}</div>`:(renewalRows||'<div class="empty-state"><div class="empty-icon">↻</div><strong>No upcoming renewals</strong><span>New service renewals will appear here.</span></div>')}</section>
<section class="panel balance-panel"><div class="panel-head"><div><h3>Outstanding overview</h3><p>Amounts to collect and pay</p></div><span class="panel-symbol">₹</span></div><div class="balance-line"><div><span class="balance-dot receivable"></span><span>Client receivables</span></div><strong class="green-text">${money(clientDue)}</strong></div><div class="balance-line"><div><span class="balance-dot payable"></span><span>Vendor payables</span></div><strong class="red-text">${money(vendorDue)}</strong></div><div class="balance-foot"><span>${activeClients===null?'Active client count unavailable':activeClients+' active cloud clients'}</span><span>${due} renewals due in 30 days</span></div></section></div>
<section class="panel quick-panel"><div class="panel-head"><div><h3>Quick actions</h3><p>Common tasks, one click away</p></div></div><div class="quick-actions"><button class="quick-action primary-action" data-add="clients"><span>＋</span><b>Add client</b></button><button class="quick-action" data-add="renewals"><span>↻</span><b>Add renewal</b></button><button class="quick-action" data-add="payments"><span>₹</span><b>Record payment</b></button><button class="quick-action" data-go="data"><span>⇩</span><b>Export backup</b></button></div></section>
<section class="panel recent-panel"><div class="panel-head"><div><h3>Recently added clients</h3><p>Your latest customer records</p></div><button class="text-action" data-go="clients">All clients <span>→</span></button></div>${recentCloudClients}</section>`}

function metric(label,value,icon,tone,note,widget=''){return `<div class="metric ${tone} ${widget?'metric-clickable':''}" ${widget?`data-widget="${widget}" role="button" tabindex="0" aria-label="Open ${label}"`:''}><div class="metric-head"><span>${label}</span><span class="metric-icon">${icon}</span></div><div class="metric-value">${value}</div><div class="metric-note">${note}</div></div>`}

async function renderCloudClients(root){
 root.innerHTML='<div class="panel"><p class="muted">Loading clients from your secure workspace…</p></div>';
 try{
  const [loaded,renewals]=await Promise.all([window.SKClients.list(),window.SKRenewals.list()]);
  const rows=dashboardIntent==='all'?[...loaded].sort((a,b)=>String(a.name||'').localeCompare(String(b.name||''))):loaded;
  const stageOptions=['Demo','Approval Pending','Processing/In Transit','Converted to Active Subscription','Not Renewing','Cancelled'];
  // A converted client with an existing base subscription is already active.
  // Additional-user rows alone do not count as the base subscription.
  const hasBaseSubscription=clientId=>renewals.some(x=>String(x.client_id)===String(clientId)&&(x.renewal_type||'subscription')!=='additional_users');
  const displayTransitionStage=client=>client.transition_status==='Converted to Active Subscription'&&hasBaseSubscription(client.id)?'Active':(client.transition_status||'—');
  const table=list=>list.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>CLIENT</th><th>COMPANY</th><th>PHONE</th><th>EMAIL</th><th>STATUS</th><th>TRANSITION STAGE</th><th>MANAGE</th></tr></thead><tbody>${list.map(r=>{const subscriptionExists=hasBaseSubscription(r.id);return `<tr><td><strong>${esc(r.name)}</strong></td><td>${esc(r.company||'—')}</td><td>${esc(r.phone||'—')}</td><td>${esc(r.email||'—')}</td><td>${esc(r.status||'Active')}</td><td>${esc(displayTransitionStage(r))}</td><td class="row-actions"><button class="secondary small" data-client-history="${esc(r.id)}">View renewals</button> ${r.transition_status==='Converted to Active Subscription'&&!subscriptionExists?`<button class="secondary small" data-client-convert="${esc(r.id)}">Create subscription</button> `:``}<button class="secondary small" data-cloud-client-edit="${esc(r.id)}">Edit</button> <button class="danger small" data-cloud-client-delete="${esc(r.id)}">Delete</button></td></tr>`}).join('')}</tbody></table></div>`:'<div class="table-empty">No matching cloud clients.</div>';
  root.innerHTML=`<div class="page-intro"><div><h3>Clients</h3><p>Customer records saved in your Supabase workspace. Customer transition tracking is an extension of each existing client record.</p></div><div class="actions"><button class="primary" id="cloud-client-add">＋ Add client</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="cloud-client-search" placeholder="Search cloud clients…"><select class="field" id="cloud-client-transition-filter" aria-label="Filter by transition stage"><option value="">All transition stages</option><option value="__pending__">Pending Renewals</option>${stageOptions.map(s=>`<option value="${esc(s)}">${esc(s)}</option>`).join('')}</select><span class="badge" id="cloud-client-count">${rows.length} cloud records</span></div><div id="cloud-client-table">${table(rows)}</div></div>`;
  const search=$('#cloud-client-search'),filter=$('#cloud-client-transition-filter');
  if(dashboardIntent==='transitionPending')filter.value='__pending__';
  const draw=()=>{
   const q=search.value.trim().toLowerCase(),stage=filter.value;
   const filtered=rows.filter(r=>{
    const matchesSearch=[r.name,r.company,r.phone,r.email,r.status,r.transition_status].some(v=>String(v||'').toLowerCase().includes(q));
    const matchesStage=stage==='__pending__'?['Demo','Approval Pending','Processing/In Transit'].includes(r.transition_status):!stage||r.transition_status===stage;
    return matchesSearch&&matchesStage;
   });
   $('#cloud-client-count').textContent=`${filtered.length} cloud records`;
   $('#cloud-client-table').innerHTML=table(filtered);
   wireCloudClientRows(rows);wireClientHistory(rows,renewals);
   root.querySelectorAll('[data-client-convert]').forEach(button=>button.onclick=async()=>{
    const client=rows.find(x=>String(x.id)===String(button.dataset.clientConvert));if(!client)return;
    button.disabled=true;button.textContent='Loading…';
    try{const opts=await window.SKRenewals.options();openCloudRenewal(null,{...opts,selectedClientId:client.id});}
    catch(error){alert(error.message||'Could not open the subscription form.');}
    finally{button.disabled=false;button.textContent='Create subscription';}
   });
  };
  search.oninput=draw;filter.onchange=draw;
  $('#cloud-client-add').onclick=()=>openCloudClientForm();draw();
 }catch(error){root.innerHTML=`<div class="panel"><h3>Cloud clients unavailable</h3><p class="error">${esc(error.message||'Unable to load cloud clients.')}</p><button class="secondary" id="cloud-client-retry">Retry</button></div>`;$('#cloud-client-retry').onclick=()=>render();}
}
function wireClientHistory(clients,renewals){
 document.querySelectorAll('[data-client-history]').forEach(button=>button.onclick=()=>{
  const client=clients.find(x=>String(x.id)===String(button.dataset.clientHistory));if(!client)return;
  const matches=renewals.filter(r=>String(r.client_id)===String(client.id)).sort((a,b)=>String(b.renewal_date||'').localeCompare(String(a.renewal_date||'')));
  const holder=$('#client-renewal-detail');
  if(holder&&holder.dataset.clientId===String(client.id)){holder.remove();return;}
  if(holder)holder.remove();
  const panel=document.createElement('section');panel.className='panel';panel.id='client-renewal-detail';panel.dataset.clientId=client.id;
  panel.innerHTML=`<div class="panel-head"><div><h3>Renewals for ${esc(client.name)}</h3><p>${matches.length} linked renewal record${matches.length===1?'':'s'} · existing cloud records only</p></div><button class="secondary small" id="close-client-renewals">Close</button></div>${matches.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>SERVICE</th><th>RENEWAL DATE</th><th>USERS</th><th>RENEWAL TYPE</th><th>CLIENT / USER / MONTH</th><th>VENDOR / USER / MONTH</th><th>CLIENT BILLING</th><th>VENDOR COST</th></tr></thead><tbody>${matches.map(r=>`<tr><td>${esc(r.service_name||'—')}</td><td>${esc(r.renewal_date||'—')}</td><td>${Number(r.user_count||1)}</td><td>${esc(r.billing_cycle||'—')}</td><td>${money(r.client_per_user_price||0)}</td><td>${money(r.vendor_per_user_price||0)}</td><td>${money(r.selling_price||0)}</td><td>${money(r.vendor_cost||0)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No renewals are linked to this client yet.</div>'}`;
  $('#content').append(panel);$('#close-client-renewals').onclick=()=>panel.remove();
 });
}
function wireCloudClientRows(rows){
 document.querySelectorAll('[data-cloud-client-edit]').forEach(b=>b.onclick=()=>{const r=rows.find(x=>x.id===b.dataset.cloudClientEdit);if(r)openCloudClientForm(r);});
 document.querySelectorAll('[data-cloud-client-delete]').forEach(b=>b.onclick=async()=>{const r=rows.find(x=>x.id===b.dataset.cloudClientDelete);if(!r)return;if(!confirm(`Delete cloud client “${r.name}”? If it is linked to a renewal, the database will prevent deletion.`))return;try{await window.SKClients.remove(r.id);await render();}catch(e){alert(e.message||'Delete failed.');}});
}
function openCloudClientForm(record=null){
 const modal=document.createElement('div');modal.className='modal-backdrop';
 modal.innerHTML=`<div class="modal"><h3>${record?'Edit':'Add'} cloud client</h3><p>Saved directly to the authenticated SK Infoworks Supabase workspace.</p><form id="cloud-client-form"><div class="form-grid"><div class="form-field"><label>Client name *</label><input class="field" name="name" required maxlength="200" value="${esc(record?.name||'')}"></div><div class="form-field"><label>Company</label><input class="field" name="company" maxlength="200" value="${esc(record?.company||'')}"></div><div class="form-field"><label>Phone</label><input class="field" name="phone" maxlength="40" value="${esc(record?.phone||'')}"></div><div class="form-field"><label>Email</label><input class="field" name="email" type="email" maxlength="254" value="${esc(record?.email||'')}"></div><div class="form-field"><label>Status</label><select class="field" name="status">${['Active','Inactive','Prospect'].map(x=>`<option ${String(record?.status||'Active')===x?'selected':''}>${x}</option>`).join('')}</select></div><div class="form-field"><label>Customer transition stage</label><select class="field" name="transition_status"><option value="">Not tracked</option>${['Demo','Approval Pending','Processing/In Transit','Converted to Active Subscription','Not Renewing','Cancelled'].map(x=>`<option value="${esc(x)}" ${String(record?.transition_status||'')===x?'selected':''}>${esc(x)}</option>`).join('')}</select></div></div><div class="modal-actions"><button type="button" class="secondary" id="cloud-client-cancel">Cancel</button><button class="primary" id="cloud-client-save">Save to cloud</button></div><p class="error" id="cloud-client-error" role="alert"></p></form></div>`;
 $('#modal-root').append(modal);$('#cloud-client-cancel').onclick=()=>modal.remove();$('#cloud-client-form').onsubmit=async e=>{e.preventDefault();const button=$('#cloud-client-save');button.disabled=true;button.textContent='Saving…';$('#cloud-client-error').textContent='';try{const data=Object.fromEntries(new FormData(e.target));if(record)await window.SKClients.update(record.id,data);else await window.SKClients.create(data);modal.remove();await render();}catch(error){$('#cloud-client-error').textContent=error.message||'Save failed.';button.disabled=false;button.textContent='Save to cloud';}};
}


async function renderCloudVendors(root){
 root.innerHTML='<div class="panel"><p class="muted">Loading vendors from your secure workspace…</p></div>';
 try{const rows=await window.SKMasters.listVendors();root.innerHTML=cloudMasterMarkup('vendors',rows);wireCloudMaster('vendors',rows);}
 catch(error){root.innerHTML=`<div class="panel"><h3>Cloud vendors unavailable</h3><p class="error">${esc(error.message||'Unable to load vendors.')}</p><button class="secondary" id="cloud-master-retry">Retry</button></div>`;$('#cloud-master-retry').onclick=()=>render();}
}
async function renderCloudServices(root){
 root.innerHTML='<div class="panel"><p class="muted">Loading services from your secure workspace…</p></div>';
 try{const [loaded,renewals]=await Promise.all([window.SKMasters.listServices(),window.SKRenewals.list()]);const rows=dashboardIntent==='active'?[...loaded].sort((a,b)=>(String(b.status||'Active')==='Active')-(String(a.status||'Active')==='Active')||String(a.name||'').localeCompare(String(b.name||''))):loaded;root.innerHTML=cloudMasterMarkup('services',rows);window.__serviceRenewals=renewals;wireCloudMaster('services',rows);wireServiceClients(rows,renewals);}
 catch(error){root.innerHTML=`<div class="panel"><h3>Cloud services unavailable</h3><p class="error">${esc(error.message||'Unable to load services.')}</p><button class="secondary" id="cloud-master-retry">Retry</button></div>`;$('#cloud-master-retry').onclick=()=>render();}
}
function cloudMasterMarkup(type,rows){
 const vendor=type==='vendors', title=vendor?'Vendors':'Services', cols=vendor?['name','contact','email','phone']:['name','description','status'];
 const head=vendor?'<th>VENDOR</th><th>CONTACT</th><th>EMAIL</th><th>PHONE</th>':'<th>SERVICE</th><th>DESCRIPTION</th><th>STATUS</th>';
 const body=rows.length?`<div class="table-wrap"><table class="data-table"><thead><tr>${head}<th>MANAGE</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(vendor?(r.contact||'—'):(r.description||'—'))}</td><td>${esc(vendor?(r.email||'—'):(r.status||'Active'))}</td>${vendor?`<td>${esc(r.phone||'—')}</td>`:''}<td class="row-actions">${!vendor?`<button class="secondary small" data-service-clients="${esc(r.id)}">View clients</button> `:``}<button class="secondary small" data-master-edit="${esc(r.id)}" data-master-type="${type}">Edit</button> <button class="danger small" data-master-delete="${esc(r.id)}" data-master-type="${type}">Delete</button></td></tr>`).join('')}</tbody></table></div>`:`<div class="table-empty">No cloud ${type} yet. Add your first ${vendor?'vendor':'service'}.</div>`;
 const note=vendor?'Vendor master records are stored in your Supabase workspace. Purchase invoices remain in the legacy local module until the financial migration stage.':'Service catalogue records are stored in your Supabase workspace. Existing renewal records remain untouched until relationship migration is implemented.';
 return `<div class="page-intro"><div><h3>${title}</h3><p>${note}</p></div><div class="actions"><button class="primary" id="cloud-master-add" data-master-type="${type}">＋ Add ${vendor?'vendor':'service'}</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="cloud-master-search" placeholder="Search cloud ${type}…"><span class="badge">${rows.length} cloud records</span></div><div id="cloud-master-table">${body}</div></div>`;
}
function wireCloudMaster(type,rows){
 const vendor=type==='vendors';
 $('#cloud-master-add').onclick=()=>openCloudMasterForm(type);
 $('#cloud-master-search').oninput=()=>{const q=$('#cloud-master-search').value.trim().toLowerCase();const filtered=rows.filter(r=>Object.values(r).some(v=>String(v??'').toLowerCase().includes(q)));const holder=$('#cloud-master-table');if(!filtered.length){holder.innerHTML='<div class="table-empty">No matching cloud records.</div>';return;}const head=vendor?'<th>VENDOR</th><th>CONTACT</th><th>EMAIL</th><th>PHONE</th>':'<th>SERVICE</th><th>DESCRIPTION</th><th>STATUS</th>';holder.innerHTML=`<div class="table-wrap"><table class="data-table"><thead><tr>${head}<th>MANAGE</th></tr></thead><tbody>${filtered.map(r=>`<tr><td>${esc(r.name)}</td><td>${esc(vendor?(r.contact||'—'):(r.description||'—'))}</td><td>${esc(vendor?(r.email||'—'):(r.status||'Active'))}</td>${vendor?`<td>${esc(r.phone||'—')}</td>`:''}<td class="row-actions">${!vendor?`<button class="secondary small" data-service-clients="${esc(r.id)}">View clients</button> `:``}<button class="secondary small" data-master-edit="${esc(r.id)}" data-master-type="${type}">Edit</button> <button class="danger small" data-master-delete="${esc(r.id)}" data-master-type="${type}">Delete</button></td></tr>`).join('')}</tbody></table></div>`;wireCloudMasterRows(type,rows);if(type==='services'&&window.__serviceRenewals)wireServiceClients(rows,window.__serviceRenewals);};
 if(type==='services')window.__serviceRenewals=window.__serviceRenewals||[];wireCloudMasterRows(type,rows);
}
function wireServiceClients(services,renewals){
 document.querySelectorAll('[data-service-clients]').forEach(button=>button.onclick=()=>{
  const service=services.find(x=>String(x.id)===String(button.dataset.serviceClients));if(!service)return;
  const matches=renewals.filter(r=>String(r.service_id)===String(service.id)).sort((a,b)=>String(a.client_name||'').localeCompare(String(b.client_name||''))||String(b.renewal_date||'').localeCompare(String(a.renewal_date||'')));
  const holder=$('#service-client-detail');if(holder&&holder.dataset.serviceId===String(service.id)){holder.remove();return;}if(holder)holder.remove();
  const panel=document.createElement('section');panel.className='panel';panel.id='service-client-detail';panel.dataset.serviceId=service.id;
  panel.innerHTML=`<div class="panel-head"><div><h3>Clients using ${esc(service.name)}</h3><p>${new Set(matches.map(r=>String(r.client_id))).size} linked client${new Set(matches.map(r=>String(r.client_id))).size===1?'':'s'} · ${matches.length} renewal record${matches.length===1?'':'s'}</p></div><button class="secondary small" id="close-service-clients">Close</button></div>${matches.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>CLIENT</th><th>RENEWAL DATE</th><th>BILLING CYCLE</th><th>SELLING PRICE</th></tr></thead><tbody>${matches.map(r=>`<tr><td><strong>${esc(r.client_name||'—')}</strong></td><td>${esc(r.renewal_date||'—')}</td><td>${esc(r.billing_cycle||'—')}</td><td>${money(r.selling_price||0)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No clients are linked to this service yet.</div>'}`;
  $('#content').append(panel);$('#close-service-clients').onclick=()=>panel.remove();
 });
}
function wireCloudMasterRows(type,rows){
 document.querySelectorAll('[data-master-edit]').forEach(b=>b.onclick=()=>{const r=rows.find(x=>x.id===b.dataset.masterEdit);if(r)openCloudMasterForm(type,r);});
 document.querySelectorAll('[data-master-delete]').forEach(b=>b.onclick=async()=>{const r=rows.find(x=>x.id===b.dataset.masterDelete);if(!r)return;const label=type==='vendors'?'vendor':'service';if(!confirm(`Delete cloud ${label} “${r.name}”? The database will prevent deletion if it is already linked to a financial record.`))return;try{if(type==='vendors')await window.SKMasters.removeVendor(r.id);else await window.SKMasters.removeService(r.id);await render();}catch(e){alert(e.message||'Delete failed.');}});
}
function openCloudMasterForm(type,record=null){
 const vendor=type==='vendors', label=vendor?'vendor':'service';const modal=document.createElement('div');modal.className='modal-backdrop';
 const fields=vendor?`<div class="form-field"><label>Vendor name *</label><input class="field" name="name" required maxlength="200" value="${esc(record?.name||'')}"></div><div class="form-field"><label>Contact person</label><input class="field" name="contact" maxlength="200" value="${esc(record?.contact||'')}"></div><div class="form-field"><label>Email</label><input class="field" name="email" type="email" maxlength="254" value="${esc(record?.email||'')}"></div><div class="form-field"><label>Phone</label><input class="field" name="phone" maxlength="40" value="${esc(record?.phone||'')}"></div><div class="form-field"><label>Notes</label><textarea class="field" name="notes" maxlength="2000">${esc(record?.notes||'')}</textarea></div>`:`<div class="form-field"><label>Service name *</label><input class="field" name="name" required maxlength="200" value="${esc(record?.name||'')}"></div><div class="form-field"><label>Description</label><textarea class="field" name="description" maxlength="2000">${esc(record?.description||'')}</textarea></div><div class="form-field"><label>Status</label><select class="field" name="status"><option ${String(record?.status||'Active')==='Active'?'selected':''}>Active</option><option ${String(record?.status||'Active')==='Inactive'?'selected':''}>Inactive</option></select></div>`;
 modal.innerHTML=`<div class="modal"><h3>${record?'Edit':'Add'} cloud ${label}</h3><p>Saved directly to the authenticated SK Infoworks Supabase workspace.</p><form id="cloud-master-form"><div class="form-grid">${fields}</div><div class="modal-actions"><button type="button" class="secondary" id="cloud-master-cancel">Cancel</button><button class="primary" id="cloud-master-save">Save to cloud</button></div><p class="error" id="cloud-master-error" role="alert"></p></form></div>`;
 $('#modal-root').append(modal);$('#cloud-master-cancel').onclick=()=>modal.remove();$('#cloud-master-form').onsubmit=async e=>{e.preventDefault();const btn=$('#cloud-master-save');btn.disabled=true;btn.textContent='Saving…';$('#cloud-master-error').textContent='';try{const data=Object.fromEntries(new FormData(e.target));if(vendor){if(record)await window.SKMasters.updateVendor(record.id,data);else await window.SKMasters.createVendor(data);}else{if(record)await window.SKMasters.updateService(record.id,data);else await window.SKMasters.createService(data);}modal.remove();await render();}catch(error){$('#cloud-master-error').textContent=error.message||'Save failed.';btn.disabled=false;btn.textContent='Save to cloud';}};
}

function miniTable(rows,cols,store=null){if(!rows.length)return '<div class="table-empty">No records yet. Add your first record to get started.</div>';const actionHead=store?'<th>MANAGE</th>':'';return `<div class="table-wrap"><table class="data-table"><thead><tr>${cols.map(c=>`<th>${c.replace(/[A-Z]/g,m=>' '+m).toUpperCase()}</th>`).join('')}${actionHead}</tr></thead><tbody>${rows.map(r=>`<tr>${cols.map(c=>`<td>${esc(r[c]??'—')}</td>`).join('')}${store?`<td class="row-actions"><button type="button" class="secondary small" data-edit-store="${store}" data-record-id="${Number(r.id)}">Edit</button>${['clients','vendors','partners','expenses'].includes(store)?` <button type="button" class="danger small" data-delete-store="${store}" data-record-id="${Number(r.id)}">Delete</button>`:''}</td>`:''}</tr>`).join('')}</tbody></table></div>`}
function tablePage(store,title,desc,rows,cols){return `<div class="page-intro"><div><h3>${title}</h3><p>${desc}</p></div><div class="actions"><button class="primary" data-add="${store}">＋ Add ${store==='clients'?'client':store==='vendors'?'vendor':store==='renewals'?'renewal':store==='partners'?'partner':'expense'}</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="table-search" placeholder="Search ${title.toLowerCase()}..."><span class="badge">${rows.length} records</span></div><div id="table-holder">${miniTable(rows,cols,store)}</div></div>`}
function sumPaymentDirection(payments,direction){return payments.reduce((sum,p)=>{const effective=p.entryType==='reversal'?p.originalDirection:p.direction;if(effective!==direction)return sum;return sum+(p.entryType==='reversal'?-1:1)*Number(p.amount||0)},0)}
function paymentHistoryTable(payments){
 if(!payments.length)return '<div class="table-empty">No payment entries recorded yet.</div>';
 const ordered=[...payments].sort((a,b)=>String(b.createdAt||b.date||'').localeCompare(String(a.createdAt||a.date||'')));
 const reversed=new Set(payments.filter(x=>x.entryType==='reversal').map(x=>Number(x.reversalOf)));
 return `<div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>PARTY</th><th>REFERENCE</th><th>AMOUNT</th><th>STATUS</th><th>MANAGE</th></tr></thead><tbody>${ordered.map(x=>{const isRev=x.entryType==='reversal',wasReversed=reversed.has(Number(x.id));const label=isRev?'Reversal':x.direction==='in'?'Client receipt':'Vendor payment';return `<tr><td>${esc(x.date||'—')}</td><td>${esc(label)}</td><td>${esc(x.party||'—')}</td><td>${esc(x.reference||'—')}</td><td>${money(x.amount)}</td><td>${isRev?'Reversal entry':wasReversed?'Reversed':'Active'}</td><td>${!isRev&&!wasReversed?`<button class="danger small" data-reverse-payment="${Number(x.id)}">Reverse</button>`:'—'}</td></tr>`}).join('')}</tbody></table></div>`;
}
function financePage(d){const clientDue=d.renewals.reduce((s,x)=>s+Math.max(0,Number(x.sellingPrice||0)-Number(x.clientPaid||0)),0),vendorDue=d.purchases.reduce((s,x)=>s+Math.max(0,Number(x.amount||0)-Number(x.paidAmount||0)),0);return `<div class="page-intro"><div><h3>Financial control centre</h3><p>Keep customer receivables and vendor payables separate.</p></div><button class="primary" data-add="payments">＋ Record payment</button></div><div class="cards">${metric('Client receivables',money(clientDue),'↓','green','Sales outstanding')}${metric('Vendor payables',money(vendorDue),'↑','red','Purchase outstanding')}${metric('Total collections',money(sumPaymentDirection(d.payments,'in')),'₹','','Money received')}${metric('Total vendor payments',money(sumPaymentDirection(d.payments,'out')),'✓','','Money paid')}</div><section class="panel"><div class="panel-head"><div><h3>Payment history</h3><p>Original entries are retained. Reversals create a separate linked audit entry and adjust the related balance.</p></div></div>${paymentHistoryTable(d.payments)}</section><div class="section-grid"><div class="info-card"><h4>Client receivables</h4><p>Amounts due from customers against sales and renewals. Track invoice reference, due date, partial receipts and overdue balances.</p></div><div class="info-card"><h4>Vendor payables</h4><p>Amounts payable to suppliers against purchase invoices. Track vendor invoice number, due date, partial payments and balances.</p></div><div class="info-card"><h4>Profitability</h4><p>Renewal-level revenue less vendor purchase cost, partner share and attributable expenses. Accrual and cash views will be reported separately.</p></div><div class="info-card"><h4>Period reports</h4><p>Monthly, quarterly, half-yearly and annual revenue, costs, profit and cash movement.</p></div></div>`}


async function startOneTimeSaleEntry(onSaved,button=null){
 if(button?.disabled)return;
 if(button){button.disabled=true;button.dataset.originalLabel=button.textContent;button.textContent='Loading…';}
 try{const options=await window.SKSales.options();openOneTimeSale(options,onSaved);}
 catch(error){alert(error.message||'Could not load one-time sale entry options.');}
 finally{if(button){button.disabled=false;button.textContent=button.dataset.originalLabel||'＋ One-time sale / licence';delete button.dataset.originalLabel;}}
}

function openOneTimeSale(opts,onSaved,record=null){
 const clients=opts.clients||[],vendors=opts.vendors||[];
 const modal=document.createElement('div');modal.className='modal-backdrop';modal.innerHTML=`<div class="modal"><div class="modal-head"><h3>${record?'Edit':'Record'} one-time licence / software sale</h3><button class="icon-btn" type="button" id="close-sale-modal">×</button></div><form id="one-time-sale-form"><div class="form-grid"><div class="form-field"><label>Client *</label><select class="field" name="client_id" required><option value="">Select client</option>${clients.map(c=>`<option value="${esc(c.id)}" ${record?.client_id===c.id?'selected':''}>${esc(c.name)}</option>`).join('')}</select></div><div class="form-field"><label>Vendor (optional)</label><select class="field" name="vendor_id"><option value="">No vendor selected</option>${vendors.map(v=>`<option value="${esc(v.id)}" ${record?.vendor_id===v.id?'selected':''}>${esc(v.name)}</option>`).join('')}</select></div><div class="form-field"><label>Product / licence *</label><input class="field" name="product_name" placeholder="Microsoft Office 2024 LTSC" value="${esc(record?.product_name||'')}" required></div><div class="form-field"><label>Sale date *</label><input class="field" type="date" name="sale_date" value="${esc(record?.sale_date||localDateISO())}" required></div><div class="form-field"><label>Quantity *</label><input class="field" type="number" min="1" step="1" name="quantity" value="${esc(record?.quantity||1)}" required></div><div class="form-field"><label>Total sale amount (₹) *</label><input class="field" type="number" min="0.01" step="0.01" name="sale_amount" value="${esc(record?.sale_amount??'')}" required></div><div class="form-field"><label>Total vendor purchase cost (₹)</label><input class="field" type="number" min="0" step="0.01" name="cost_amount" value="${esc(record?.cost_amount??0)}" required></div><div class="form-field" style="grid-column:1/-1"><label>Notes</label><input class="field" name="notes" value="${esc(record?.notes||'')}"></div></div><p class="muted">Record the sale first. Use Client receipt and Vendor payment to enter each actual payment separately, including partial payments. One-time products are excluded from recurring renewal forecasts.</p><div class="actions"><button class="secondary" type="button" id="cancel-sale">Cancel</button><button class="primary" type="submit">${record?'Save changes':'Save sale'}</button></div></form></div>`;document.body.appendChild(modal);const close=()=>modal.remove();modal.querySelector('#close-sale-modal').onclick=close;modal.querySelector('#cancel-sale').onclick=close;modal.querySelector('form').onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));try{await window.SKSales.save(data,record?.id);close();await onSaved();}catch(err){alert(err.message||'Could not save sale.')}};
}
function openOneTimeSalePayment(sale,direction,onSaved){
 if(!sale)return;const due=direction==='in'?Number(sale.sale_amount||0)-Number(sale.amount_received||0):Number(sale.cost_amount||0)-Number(sale.vendor_paid_amount||0);if(direction==='out'&&!sale.vendor_id)return alert('Select a vendor on this sale before recording a vendor payment.');if(due<=0)return alert('There is no outstanding amount for this payment direction.');
 const modal=document.createElement('div');modal.className='modal-backdrop';modal.innerHTML=`<div class="modal"><h3>${direction==='in'?'Record client receipt':'Record vendor payment'}</h3><p>${esc(sale.clients?.name||'Client')} · ${esc(sale.product_name)}<br>${direction==='out'?`Vendor: ${esc(sale.vendors?.name||'Vendor')}<br>`:''}Outstanding: <strong>${money(due)}</strong></p><form id="sale-payment-form"><div class="form-grid"><div class="form-field"><label>Amount (₹) *</label><input class="field" name="amount" type="number" min="0.01" max="${due.toFixed(2)}" step="0.01" required></div><div class="form-field"><label>Payment date *</label><input class="field" name="paymentDate" type="date" value="${localDateISO()}" required></div><div class="form-field"><label>Reference</label><input class="field" name="reference" maxlength="160"></div><div class="form-field"><label>Notes</label><input class="field" name="notes" maxlength="500"></div></div><div class="modal-actions"><button type="button" class="secondary" id="sale-payment-cancel">Cancel</button><button class="primary" id="sale-payment-save">Save payment</button></div></form></div>`;document.body.appendChild(modal);modal.querySelector('#sale-payment-cancel').onclick=()=>modal.remove();modal.querySelector('form').onsubmit=async e=>{e.preventDefault();const btn=modal.querySelector('#sale-payment-save');btn.disabled=true;try{const d=Object.fromEntries(new FormData(e.target));await window.SKSales.recordPayment({...d,saleId:sale.id,direction});modal.remove();onSaved();}catch(err){alert(err.message||'Payment not recorded.');btn.disabled=false;}};
}
async function openOneTimeSaleHistory(sale){
 if(!sale)return;try{const payments=(await window.SKSales.listPayments()).filter(p=>String(p.sale_id)===String(sale.id));const reversed=new Set(payments.filter(p=>p.entry_type==='reversal').map(p=>p.reversal_of_payment_id));const rows=payments.map(p=>`<tr><td>${esc(p.payment_date)}</td><td>${p.entry_type==='reversal'?'Reversal':p.direction==='in'?'Client receipt':'Vendor payment'}</td><td>${money(p.amount)}</td><td>${esc(p.reference||'—')}</td><td>${esc(p.reversal_reason||p.notes||'—')}</td><td>${p.entry_type==='reversal'?'Reversal':reversed.has(p.id)?'Reversed':`<button class="danger small" data-sale-reverse="${esc(p.id)}">Reverse</button>`}</td></tr>`).join('')||'<tr><td colspan="6">No payment entries recorded.</td></tr>';const modal=document.createElement('div');modal.className='modal-backdrop';modal.innerHTML=`<div class="modal modal-wide"><h3>One-time sale payment history</h3><p>${esc(sale.clients?.name||'Client')} · ${esc(sale.product_name)}</p><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>AMOUNT</th><th>REFERENCE</th><th>NOTES</th><th>STATUS / ACTION</th></tr></thead><tbody>${rows}</tbody></table></div><div class="modal-actions"><button class="secondary" id="sale-history-close">Close</button></div></div>`;document.body.appendChild(modal);modal.querySelector('#sale-history-close').onclick=()=>modal.remove();modal.querySelectorAll('[data-sale-reverse]').forEach(b=>b.onclick=async()=>{const reason=prompt('Reason for reversing this payment (3–500 characters):');if(reason===null)return;if(reason.trim().length<3||reason.trim().length>500)return alert('Enter a valid reason.');if(!confirm('Create a separate reversal entry? The original payment will be retained.'))return;try{await window.SKSales.reversePayment({paymentId:b.dataset.saleReverse,reversalDate:localDateISO(),reason});modal.remove();await openOneTimeSaleHistory(sale);}catch(e){alert(e.message);}});}catch(e){alert(e.message||'Could not load sale history.');}
}
function buildRenewalForecast(rows, from, to) {
 const selected = (rows || []).filter(r => String(r.billing_cycle || '') !== 'One-time' && String(r.renewal_date || '') >= from && String(r.renewal_date || '') <= to)
  .sort((a,b) => String(a.renewal_date || '').localeCompare(String(b.renewal_date || '')) || String(a.client_name || '').localeCompare(String(b.client_name || '')));
 return selected.reduce((out, r) => {
  const revenue=Number(r.selling_price||0), vendor=Number(r.vendor_cost||0), partner=Number(r.partner?.amount||0);
  out.rows.push({...r,forecast_revenue:revenue,forecast_vendor:vendor,forecast_partner:partner,forecast_profit:revenue-vendor-partner});
  out.revenue+=revenue; out.vendor+=vendor; out.partner+=partner; out.profit+=revenue-vendor-partner; return out;
 },{rows:[],revenue:0,vendor:0,partner:0,profit:0});
}

async function renderProfitability(){
 const root=$('#content');$('#page-crumb').textContent=titles.profitability[0];$('#page-title').textContent=titles.profitability[1];
 root.innerHTML='<div class="panel"><p>Loading renewal profitability from your cloud workspace…</p></div>';
 try{
  const [rows, payments, partnerFinance, expenses, sales, saleClients, salePayments] = await Promise.all([window.SKRenewals.list(), window.SKFinance.listPayments(), window.SKFinance.listPartnerFinance(), window.SKExpenses.list(), window.SKSales.list(), window.SKSales.options(), window.SKSales.listPayments()]);
  const today=new Date(), monthStart=new Date(today.getFullYear(),today.getMonth(),1), monthEnd=new Date(today.getFullYear(),today.getMonth()+1,0);
  const iso=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const start=iso(monthStart),end=iso(monthEnd);
  const calc=r=>{const revenue=Number(r.selling_price||0),vendor=Number(r.vendor_cost||0),partner=Number(r.partner?.amount||0);return {revenue,vendor,partner,profit:revenue-vendor-partner}};
  const draw=(from,to)=>{
   const selectedSales=sales.filter(x=>x.sale_date&&x.sale_date>=from&&x.sale_date<=to);
   const oneTimeMargin=selectedSales.reduce((n,x)=>n+Number(x.sale_amount||0)-Number(x.cost_amount||0),0);
   const saleCash=salePayments.filter(x=>x.payment_date>=from&&x.payment_date<=to&&x.direction==='in').reduce((n,x)=>n+(x.entry_type==='reversal'?-1:1)*Number(x.amount||0),0);
   // Actual-period sales are recognised in the month the first client receipt is recorded.
   // Renewal dates are reserved for upcoming forecasts, not used to erase already-collected sales.
   const firstReceiptByRenewal=new Map();payments.filter(p=>p.direction==='in'&&p.entry_type!=='reversal'&&p.renewal_id).forEach(p=>{const k=String(p.renewal_id),v=String(p.payment_date||'');if(v&&(!firstReceiptByRenewal.has(k)||v<firstReceiptByRenewal.get(k)))firstReceiptByRenewal.set(k,v)});
   const selected=rows.filter(r=>r.billing_cycle!=='One-time'&&firstReceiptByRenewal.has(String(r.id))&&firstReceiptByRenewal.get(String(r.id))>=from&&firstReceiptByRenewal.get(String(r.id))<=to).sort((a,b)=>String(firstReceiptByRenewal.get(String(b.id))||'').localeCompare(String(firstReceiptByRenewal.get(String(a.id))||'')));
   const forecast=buildRenewalForecast(rows,from,to);
   const forecastRows=forecast.rows;
   const renewalById=new Map(rows.map(r=>[String(r.id),r]));
   const actualReceiptRows=[...payments.filter(p=>p.direction==='in'&&p.payment_date>=from&&p.payment_date<=to).map(p=>{const r=renewalById.get(String(p.renewal_id));return {date:p.payment_date,client:r?.client_name||p.party_name||'Client',service:r?.service_name||'—',users:Number(r?.user_count||1),cycle:r?.billing_cycle||'—',type:p.entry_type==='reversal'?'Reversal':'Client receipt',amount:Number(p.amount||0)*(p.entry_type==='reversal'?-1:1),reference:p.reference||'—'}}),...salePayments.filter(p=>p.direction==='in'&&p.payment_date>=from&&p.payment_date<=to).map(p=>{const sale=sales.find(x=>String(x.id)===String(p.sale_id));return {date:p.payment_date,client:sale?.clients?.name||'Client',service:sale?.product_name||'One-time product',users:'—',cycle:'One-time',type:p.entry_type==='reversal'?'Reversal':'One-time receipt',amount:Number(p.amount||0)*(p.entry_type==='reversal'?-1:1),reference:p.reference||'—'}})].sort((a,b)=>String(b.date).localeCompare(String(a.date))).map(x=>`<tr><td>${esc(x.date)}</td><td><strong>${esc(x.client)}</strong></td><td>${esc(x.service)}</td><td>${x.users}</td><td>${esc(x.cycle)}</td><td>${esc(x.type)}</td><td>${money(x.amount)}</td><td>${esc(x.reference)}</td></tr>`).join('')||'<tr><td colspan="8" class="table-empty">No client receipt transactions in this period.</td></tr>';
   const installs=rows.filter(r=>{const d=firstReceiptByRenewal.get(String(r.id));return d&&d>=from&&d<=to&&(Number(r.installation_charge||0)!==0||Number(r.installation_cost||0)!==0)});
   const installCharge=installs.reduce((n,r)=>n+Number(r.installation_charge||0),0), installCost=installs.reduce((n,r)=>n+Number(r.installation_cost||0),0), installMargin=installCharge-installCost;
   const totals=selected.reduce((a,r)=>{const c=calc(r);a.revenue+=c.revenue;a.vendor+=c.vendor;a.partner+=c.partner;a.profit+=c.profit;return a},{revenue:0,vendor:0,partner:0,profit:0});
   const forecastTotals=forecast;
   const table=selected.length?selected.map(r=>{const c=calc(r);return `<tr><td>${esc(r.renewal_date||'—')}</td><td><strong>${esc(r.client_name)}</strong></td><td>${esc(r.service_name)}</td><td>${money(c.revenue)}</td><td>${money(c.vendor)}</td><td>${money(c.partner)}</td><td><strong class="${c.profit>=0?'green-text':'red-text'}">${money(c.profit)}</strong></td></tr>`}).join(''):'<tr><td colspan="7" class="table-empty">No renewals found in this period.</td></tr>';
   const inCash=payments.filter(x=>x.payment_date>=from&&x.payment_date<=to).reduce((n,x)=>n+(x.entry_type==='reversal'?-1:1)*(x.direction==='in'?Number(x.amount||0):0),0)+saleCash;
   const saleVendorCash=salePayments.filter(x=>x.payment_date>=from&&x.payment_date<=to&&x.direction==='out').reduce((n,x)=>n+(x.entry_type==='reversal'?-1:1)*Number(x.amount||0),0);
   const outCash=payments.filter(x=>x.payment_date>=from&&x.payment_date<=to).reduce((n,x)=>n+(x.entry_type==='reversal'?-1:1)*(x.direction==='out'?Number(x.amount||0):0),0)+saleVendorCash;
   const partnerCash=(partnerFinance.payments||[]).filter(x=>x.payment_date>=from&&x.payment_date<=to).reduce((n,x)=>n+(x.entry_type==='reversal'?-1:1)*Number(x.amount||0),0);
   const expenseCash=(expenses||[]).filter(x=>x.expense_date>=from&&x.expense_date<=to).reduce((n,x)=>n+Number(x.amount||0),0);
   const cashProfit=inCash-outCash-partnerCash-expenseCash;
   // Overall result combines realised recurring margin, one-time margins and expenses.
   // The next renewal date is used only for the forecast card below.
   const companyProfit=totals.profit+installMargin+oneTimeMargin-expenseCash;
   const holder=$('#profit-results');if(!holder)return;
   holder.innerHTML=`<div class="cards">${metric('Net cash movement',money(cashProfit),'₹',cashProfit>=0?'green':'red','Cash received − payments made − recorded expenses; unpaid vendor costs are not deducted here')}${metric('Cash received',money(inCash),'＋','green','Renewal and one-time sale receipts recorded in selected period')}${metric('Overall company result',money(companyProfit),'Σ',companyProfit>=0?'green':'red','Recurring margin + installation + licence margin − recorded operating expenses')}${metric('Expected renewal profit',money(forecastTotals.profit),'↗',forecastTotals.profit>=0?'green':'red','Renewals due in selected period (forecast)')}</div><div class="cards">${metric('One-time installation margin',money(installMargin),'＋',installMargin>=0?'green':'red',`${installs.length} installations recognised on first receipt · ${money(installCharge)} billed − ${money(installCost)} cost`)}${metric('Renewal billing recognised',money(totals.revenue),'₹','green','Billed recurring renewal value')}${metric('Vendor costs',money(totals.vendor),'−','red','Recurring vendor cost')}${metric('Partner costs',money(totals.partner),'−','','Applicable partner cost')}</div><section class="panel"><div class="panel-head"><div><h3>Company profit register</h3><p>One consistent table for recurring renewals and one-time licence sales. Category identifies the transaction; one-time sales never enter the renewal forecast.</p></div><span class="badge">${selected.length+selectedSales.length} records</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>CATEGORY</th><th>DATE</th><th>CLIENT</th><th>SERVICE / PRODUCT</th><th>CLIENT BILLING</th><th>VENDOR COST</th><th>PARTNER COST</th><th>COMPANY PROFIT</th><th>MANAGE</th></tr></thead><tbody>${selected.map(r=>{const c=calc(r);return `<tr><td><span class="badge">Renewal</span></td><td>${esc(firstReceiptByRenewal.get(String(r.id))||'—')}</td><td><strong>${esc(r.client_name||'—')}</strong></td><td>${esc(r.service_name||'—')}</td><td>${money(c.revenue)}</td><td>${money(c.vendor)}</td><td>${money(c.partner)}</td><td><strong class="${c.profit>=0?'green-text':'red-text'}">${money(c.profit)}</strong></td><td>—</td></tr>`}).join('')}${[...sales].filter(x=>x.sale_date&&x.sale_date>=from&&x.sale_date<=to).map(x=>{const margin=Number(x.sale_amount||0)-Number(x.cost_amount||0);return `<tr><td><span class="badge">One-time sale</span></td><td>${esc(x.sale_date)}</td><td><strong>${esc(x.clients?.name||'—')}</strong></td><td>${esc(x.product_name||'Licence')} · Qty ${Number(x.quantity||1)}</td><td>${money(x.sale_amount)}</td><td>${money(x.cost_amount)}</td><td>—</td><td><strong class="${margin>=0?'green-text':'red-text'}">${money(margin)}</strong></td><td class="row-actions"><button class="secondary small" data-profit-sale-edit="${esc(x.id)}">Edit</button> <button class="secondary small" data-profit-sale-history="${esc(x.id)}">History</button></td></tr>`}).join('')}${installs.map(r=>{const margin=Number(r.installation_charge||0)-Number(r.installation_cost||0);return `<tr><td><span class="badge">Installation</span></td><td>${esc(firstReceiptByRenewal.get(String(r.id))||'—')}</td><td>${esc(r.client_name||'—')}</td><td>${esc(r.service_name||'Installation')}</td><td>${money(r.installation_charge||0)}</td><td>${money(r.installation_cost||0)}</td><td>—</td><td><strong class="${margin>=0?'green-text':'red-text'}">${money(margin)}</strong></td><td>—</td></tr>`}).join('')}<tr><td><span class="badge">Operating expenses</span></td><td>${esc(from)} – ${esc(to)}</td><td>—</td><td>Recorded expenses</td><td>—</td><td>${money(expenseCash)}</td><td>—</td><td><strong class="${expenseCash<=0?'green-text':'red-text'}">${money(-expenseCash)}</strong></td><td>—</td></tr>${!selected.length&&!selectedSales.length&&!installs.length?'<tr><td colspan="9" class="table-empty">No profit records in this selected period.</td></tr>':''}</tbody></table><div class="balance-foot"><b>Total company profit in selected period</b><strong class="${companyProfit>=0?'green-text':'red-text'}">${money(companyProfit)}</strong></div></div></section><section class="panel"><div class="panel-head"><div><h3>Actual client receipts</h3><p>Recorded client receipt transactions dated ${esc(from)} to ${esc(to)}. Partial receipts and reversals appear separately.</p></div><span class="badge">${payments.filter(p=>p.direction==='in'&&p.payment_date>=from&&p.payment_date<=to).length+salePayments.filter(p=>p.direction==='in'&&p.payment_date>=from&&p.payment_date<=to).length} transactions</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>RECEIPT DATE</th><th>CLIENT</th><th>SERVICE / PRODUCT</th><th>USERS</th><th>CYCLE / CATEGORY</th><th>TYPE</th><th>AMOUNT</th><th>REFERENCE</th></tr></thead><tbody>${actualReceiptRows}</tbody></table></div></section><section class="panel"><div class="panel-head"><div><h3>Upcoming renewal forecast</h3><p>${forecastRows.length} recurring renewals due between ${esc(from)} and ${esc(to)}. These are expected amounts, not received cash.</p></div></div><div class="cards">${metric('Expected client billing',money(forecastTotals.revenue),'₹','green','Recurring renewal billing due in selected period')}${metric('Expected vendor cost',money(forecastTotals.vendor),'−','red','Vendor cost including the yearly 11-month rule')}${metric('Expected partner cost',money(forecastTotals.partner),'−','','Applicable partner cost')}${metric('Expected company profit',money(forecastTotals.profit),'↗',forecastTotals.profit>=0?'green':'red','Client billing − vendor cost − partner cost')}</div><div class="table-wrap"><table class="data-table"><thead><tr><th>RENEWAL DATE</th><th>CLIENT</th><th>SERVICE</th><th>USERS</th><th>CYCLE</th><th>CLIENT BILLING</th><th>VENDOR COST</th><th>PARTNER COST</th><th>EXPECTED PROFIT</th></tr></thead><tbody>${forecastRows.length?forecastRows.map(r=>`<tr><td>${esc(r.renewal_date||'—')}</td><td><strong>${esc(r.client_name||'—')}</strong></td><td>${esc(r.service_name||'—')}</td><td>${Number(r.user_count||1)}</td><td>${esc(r.billing_cycle||'—')}</td><td>${money(r.forecast_revenue)}</td><td>${money(r.forecast_vendor)}</td><td>${money(r.forecast_partner)}</td><td><strong class="${r.forecast_profit>=0?'green-text':'red-text'}">${money(r.forecast_profit)}</strong></td></tr>`).join(''):'<tr><td colspan="9" class="table-empty">No recurring renewals due in this selected period.</td></tr>'}</tbody></table></div></section>`;
  };
  root.innerHTML=`<div class="page-intro"><div><h3>Profit &amp; Analytics</h3><p>Separate actual cash and realised margins from upcoming recurring renewal forecasts.</p></div></div><section class="panel"><div class="panel-head"><div><h3>Sales &amp; profit timeline</h3><p>Past/current figures use recorded activity. Upcoming months show recurring subscriptions only.</p></div></div><div id="month-glance" class="cards"></div></section><section class="panel"><div class="panel-head"><div><h3>Choose reporting period</h3><p>Actual results use recorded receipt/payment dates. Forecasts use renewal due dates and include recurring subscriptions only; installation and one-time sales are excluded.</p></div></div><div class="form-grid"><div class="form-field"><label for="profit-from">From date</label><input class="field" type="date" id="profit-from" value="${start}"></div><div class="form-field"><label for="profit-to">To date</label><input class="field" type="date" id="profit-to" value="${end}"></div></div><div class="actions" style="margin-top:14px"><button class="secondary" id="profit-this-month">This month</button><button class="secondary" id="profit-this-year">This year</button><button class="primary" id="profit-apply">Apply period</button></div></section><div id="profit-results"></div><p class="muted" style="font-size:11px;margin:12px 2px">Actual cash profit = recorded client receipts − recorded vendor payments − partner payments − recorded operating expenses for the selected payment/expense dates. Expected renewal profit is a forecast, not cash received. Tax and unrecorded costs are excluded. Installation charges/costs remain one-time fields and are not added to recurring renewal totals.</p>`;
  const glance=$('#month-glance');
  const monthKey=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
  const monthLabel=k=>new Date(`${k}-01T00:00:00`).toLocaleDateString('en-IN',{month:'long',year:'numeric'});
  const monthOffset=(offset)=>{const d=new Date();d.setDate(1);d.setMonth(d.getMonth()+offset);return monthKey(d)};
  const firstReceiptByRenewal=new Map();payments.filter(p=>p.direction==='in'&&p.entry_type!=='reversal'&&p.renewal_id).forEach(p=>{const k=String(p.renewal_id),v=String(p.payment_date||'');if(v&&(!firstReceiptByRenewal.has(k)||v<firstReceiptByRenewal.get(k)))firstReceiptByRenewal.set(k,v)});
  const glanceMonth=k=>{const isFuture=k>monthKey(new Date());const recurring=rows.filter(r=>String(r.billing_cycle||'')!=='One-time'&&(isFuture?String(r.renewal_date||'').slice(0,7)===k:String(firstReceiptByRenewal.get(String(r.id))||'').slice(0,7)===k));const revenue=recurring.reduce((n,r)=>n+Number(r.selling_price||0),0),vendor=recurring.reduce((n,r)=>n+Number(r.vendor_cost||0),0),partner=recurring.reduce((n,r)=>n+Number(r.partner?.amount||0),0);if(isFuture)return {label:monthLabel(k),revenue,profit:revenue-vendor-partner,future:true};const installs=rows.filter(r=>String(firstReceiptByRenewal.get(String(r.id))||'').slice(0,7)===k&&(Number(r.installation_charge||0)||Number(r.installation_cost||0)));const installMargin=installs.reduce((n,r)=>n+Number(r.installation_charge||0)-Number(r.installation_cost||0),0);const licences=sales.filter(x=>String(x.sale_date||'').slice(0,7)===k);const licenceMargin=licences.reduce((n,x)=>n+Number(x.sale_amount||0)-Number(x.cost_amount||0),0);const expense=expenses.filter(x=>String(x.expense_date||'').slice(0,7)===k).reduce((n,x)=>n+Number(x.amount||0),0);return {label:monthLabel(k),revenue,profit:revenue-vendor-partner+installMargin+licenceMargin-expense,future:false}};
  glance.innerHTML=[-1,0,1].map(offset=>{const x=glanceMonth(monthOffset(offset));return `<div class="metric"><div class="metric-head"><span>${offset<0?'Previous month':offset===0?'Current month':'Upcoming month'}</span><span class="metric-icon">${offset>0?'↗':'₹'}</span></div><div class="metric-note">${esc(x.label)}</div><div class="metric-value">${money(x.profit)}</div><div class="metric-note">${x.future?'Expected recurring profit only':'Recorded sales margin less costs and expenses'}</div><div class="metric-note">Recurring sales: ${money(x.revenue)}</div></div>`}).join('');
  const from=$('#profit-from'),to=$('#profit-to');$('#profit-apply').onclick=()=>{if(!from.value||!to.value||from.value>to.value){alert('Select a valid date range.');return;}draw(from.value,to.value)};
  $('#profit-this-month').onclick=()=>{from.value=start;to.value=end;draw(start,end)};
  $('#profit-this-year').onclick=()=>{const a=`${today.getFullYear()}-01-01`,b=`${today.getFullYear()}-12-31`;from.value=a;to.value=b;draw(a,b)};
  draw(start,end);
  root.querySelectorAll('[data-profit-sale-history]').forEach(b=>b.onclick=()=>openOneTimeSaleHistory(sales.find(x=>String(x.id)===String(b.dataset.profitSaleHistory))));
  root.querySelectorAll('[data-profit-sale-edit]').forEach(b=>b.onclick=async()=>{const sale=sales.find(x=>String(x.id)===String(b.dataset.profitSaleEdit));openOneTimeSale(saleClients,()=>renderProfitability(),sale);});
 }catch(e){root.innerHTML=`<div class="panel"><h3>Profitability could not be loaded</h3><p>${esc(e.message||'Please try again.')}</p><button class="secondary" onclick="go('profitability')">Retry</button></div>`;}
}


async function openCloudPurchaseEditor(record,onSaved){
 if(!record)return;
 try{
  const opts=await window.SKRenewals.options();
  const eligible=opts.vendors;
  const modal=document.createElement('div');modal.className='modal-backdrop';
  modal.innerHTML=`<div class="modal"><h3>Edit vendor payable</h3><p>Correct the vendor, linked client renewal, invoice details or purchase amount. Existing payment history is protected.</p><form id="cloud-purchase-edit-form"><div class="form-grid">
  <div class="form-field"><label>Vendor *</label><select class="field" name="vendor_id" required>${eligible.map(v=>`<option value="${esc(v.id)}" ${String(v.id)===String(record.vendor_id)?'selected':''}>${esc(v.name)}</option>`).join('')}</select></div>
  <div class="form-field"><label>Linked client renewal</label><select class="field" name="renewal_id"><option value="">No client linked</option>${(await window.SKRenewals.list()).filter(r=>String(r.vendor_id||'')===String(record.vendor_id)||String(r.id)===String(record.renewal_id||'')).map(r=>`<option value="${esc(r.id)}" ${String(r.id)===String(record.renewal_id||'')?'selected':''}>${esc(r.clients?.name||'Client')} — ${esc(r.services?.name||'Service')} · ${esc(r.renewal_date||'')}</option>`).join('')}</select></div>
  <div class="form-field"><label>Invoice number</label><input class="field" name="invoice_no" maxlength="120" value="${esc(record.invoice_no||'')}"></div>
  <div class="form-field"><label>Due date *</label><input class="field" type="date" name="due_date" required value="${esc(record.due_date||'')}"></div>
  <div class="form-field"><label>Purchase amount (₹) *</label><input class="field" type="number" min="0" step="0.01" name="amount" required value="${esc(record.amount??0)}"></div>
  </div><div class="modal-actions"><button type="button" class="secondary" id="purchase-edit-cancel">Cancel</button><button class="primary" type="submit">Save changes</button></div></form></div>`;
  $('#modal-root').append(modal);modal.querySelector('#purchase-edit-cancel').onclick=()=>modal.remove();
  modal.querySelector('[name="vendor_id"]').onchange=async e=>{const vendorId=e.target.value;const renewals=await window.SKRenewals.list();const select=modal.querySelector('[name="renewal_id"]');select.innerHTML='<option value="">No client linked</option>'+renewals.filter(r=>String(r.vendor_id||'')===String(vendorId)).map(r=>`<option value="${esc(r.id)}">${esc(r.clients?.name||'Client')} — ${esc(r.services?.name||'Service')} · ${esc(r.renewal_date||'')}</option>`).join('');};
  modal.querySelector('form').onsubmit=async e=>{e.preventDefault();const btn=modal.querySelector('button[type="submit"]');btn.disabled=true;try{const data=Object.fromEntries(new FormData(e.target));await window.SKFinance.updatePurchaseRecord(record.id,data);modal.remove();await onSaved();}catch(err){alert(err.message||'Purchase could not be updated.');btn.disabled=false;}};
 }catch(err){alert(err.message||'Could not open purchase editor.');}
}
async function openCloudRenewalFromFinance(record){
 try{const opts=await window.SKRenewals.options();openCloudRenewal(record,opts,()=>renderCloudFinance());}
 catch(err){alert(err.message||'Could not open renewal editor.');}
}

async function renderCloudFinance(){
 const root=$('#content');
 root.innerHTML='<div class="panel"><p class="muted">Loading workspace financial records…</p></div>';
 try{
  const [balances,payments,partnerFinance,sales,salePayments]=await Promise.all([window.SKFinance.listBalances(),window.SKFinance.listPayments(),window.SKFinance.listPartnerFinance(),window.SKSales.list(),window.SKSales.listPayments()]);
  const renewals=balances.renewals||[], purchases=balances.purchases||[], renewalById=new Map(renewals.map(r=>[String(r.id),r])), partnerBalances=partnerFinance.balances||[], partnerPayments=partnerFinance.payments||[];
  // Keep Financials Edit actions delegated from the persistent content root.
  // The tables are rebuilt with innerHTML, so delegation survives every re-render.
  root.__financeEditRecords={renewals,purchases};
  if(!root.dataset.financeEditClickBound){
   root.addEventListener('click',async event=>{
    const button=event.target.closest('[data-fin-renewal-edit], [data-fin-purchase-edit]');
    if(!button||!root.contains(button))return;
    event.preventDefault();
    if(button.disabled)return;
    button.disabled=true;
    try{
     const records=root.__financeEditRecords||{};
     if(button.hasAttribute('data-fin-renewal-edit')){
      const record=(records.renewals||[]).find(r=>String(r.id)===String(button.dataset.finRenewalEdit));
      if(!record)throw new Error('Renewal record not found. Refresh Financials and try again.');
      await openCloudRenewalFromFinance(record);
     }else{
      const record=(records.purchases||[]).find(r=>String(r.id)===String(button.dataset.finPurchaseEdit));
      if(!record)throw new Error('Vendor payable record not found. Refresh Financials and try again.');
      await openCloudPurchaseEditor(record,renderCloudFinance);
     }
    }catch(error){alert(error.message||'Could not open the financial record editor.');}
    finally{if(button.isConnected)button.disabled=false;}
   });
   root.dataset.financeEditClickBound='true';
  }
  const netByDirection=(list,dir)=>list.filter(p=>p.direction===dir).reduce((n,p)=>n+(p.entry_type==='reversal'?-1:1)*Number(p.amount||0),0);
  const incoming=netByDirection(payments,'in')+netByDirection(salePayments,'in');
  const outgoing=netByDirection(payments,'out')+netByDirection(salePayments,'out');
  const clientDue=renewals.reduce((n,r)=>n+Number(r.client_due||0),0)+sales.reduce((n,r)=>n+Math.max(0,Number(r.sale_amount||0)-Number(r.amount_received||0)),0),vendorDue=purchases.reduce((n,r)=>n+Number(r.amount_due||0),0)+sales.filter(r=>r.vendor_id).reduce((n,r)=>n+Math.max(0,Number(r.cost_amount||0)-Number(r.vendor_paid_amount||0)),0);
  const reversed=new Set(payments.filter(p=>p.entry_type==='reversal').map(p=>p.reversal_of_payment_id));
  const purchaseById=new Map(purchases.map(x=>[String(x.id),x]));
  const history=[...payments].sort((a,b)=>String(b.payment_date||'').localeCompare(String(a.payment_date||''))||String(b.created_at||'').localeCompare(String(a.created_at||''))).map(p=>{
   const linkedPurchase=p.purchase_id?purchaseById.get(String(p.purchase_id)):null;const linkedRenewal=linkedPurchase?.renewal_id?renewalById.get(String(linkedPurchase.renewal_id)):null;
   const isReversal=p.entry_type==='reversal', canReverse=!isReversal&&!reversed.has(p.id)&&['owner','admin'].includes(String(window.SKAuth.membership?.role||'').toLowerCase());
   const label=p.direction==='in'?'Client receipt':'Vendor payment';
   return `<tr><td>${esc(p.payment_date||'')}</td><td>${isReversal?'Reversal':label}</td><td>${esc(p.party_name||'—')}${linkedRenewal?`<br><span class="muted">Client: ${esc(linkedRenewal.clients?.name||'—')} · ${esc(linkedRenewal.services?.name||'')}</span>`:''}</td><td>${esc(p.reference||'—')}</td><td>${money(p.amount)}</td><td>${isReversal?`<span class="badge">${esc(p.reversal_reason||'Reversed')}</span>`:canReverse?`<button class="secondary small" data-cloud-reverse="${esc(p.id)}">Reverse</button>`:reversed.has(p.id)?'<span class="muted">Reversed</span>':'—'}</td></tr>`;
  }).join('');
  const saleById=new Map(sales.map(x=>[String(x.id),x]));
  const reversedSaleIds=new Set(salePayments.filter(p=>p.entry_type==='reversal').map(p=>String(p.reversal_of_payment_id)));
  const saleHistory=salePayments.map(p=>{const sale=saleById.get(String(p.sale_id));const reversal=p.entry_type==='reversal';const canReverse=!reversal&&!reversedSaleIds.has(String(p.id))&&['owner','admin'].includes(String(window.SKAuth.membership?.role||'').toLowerCase());return `<tr><td>${esc(p.payment_date||'')}</td><td>${reversal?'Reversal':p.direction==='in'?'Client receipt · One-time sale':'Vendor payment · One-time sale'}</td><td>${esc(p.direction==='in'?(sale?.clients?.name||'Client'):(sale?.vendors?.name||'Vendor'))}<br><span class="muted">${esc(sale?.product_name||'Licence')}</span></td><td>${esc(p.reference||'—')}</td><td>${money(p.amount)}</td><td>${reversal?esc(p.reversal_reason||'Reversal'):canReverse?`<button class="secondary small" data-sale-payment-reverse="${esc(p.id)}">Reverse</button>`:reversedSaleIds.has(String(p.id))?'<span class="muted">Reversed</span>':'—'}</td></tr>`}).join('');
  const allHistory=[history,saleHistory].filter(Boolean).join('')||'<tr><td colspan="6" class="table-empty">No cloud payment entries yet.</td></tr>';
  const receivableRows=[...renewals.map(r=>`<tr><td><span class="badge">Renewal</span></td><td>${esc(r.clients?.name||'Client')}</td><td>${esc(r.services?.name||'—')}</td><td>${esc(r.renewal_date||'—')}</td><td>${money(r.selling_price)}</td><td>${money(r.client_paid)}</td><td>${money(r.client_due)}</td><td>${Number(r.client_due)>0?`<button class="secondary small" data-client-pay="${esc(r.id)}">Record payment</button>`:''} <button class="secondary small" data-fin-renewal-edit="${esc(r.id)}">Edit</button></td></tr>`),...sales.map(x=>{const due=Math.max(0,Number(x.sale_amount||0)-Number(x.amount_received||0));return `<tr><td><span class="badge">One-time sale</span></td><td>${esc(x.clients?.name||'Client')}</td><td>${esc(x.product_name||'Licence')}</td><td>${esc(x.sale_date||'—')}</td><td>${money(x.sale_amount)}</td><td>${money(x.amount_received)}</td><td>${money(due)}</td><td class="row-actions">${due>0?`<button class="secondary small" data-sale-client-pay="${esc(x.id)}">Record receipt</button>`:''} <button class="secondary small" data-fin-sale-history="${esc(x.id)}">History</button></td></tr>`})].join('')||'<tr><td colspan="8" class="table-empty">No client receivables found.</td></tr>';
  const payableRows=[...purchases.map(r=>{const linked=r.renewal_id?renewalById.get(String(r.renewal_id)):null;const eligible=renewals.filter(x=>String(x.vendor_id||'')===String(r.vendor_id||''));const linkControl=linked?`<strong>${esc(linked.clients?.name||'Client')}</strong><br><span class="muted">${esc(linked.services?.name||'Renewal')}</span>`:`<select class="field small" data-purchase-link="${esc(r.id)}"><option value="">Link to client renewal…</option>${eligible.map(x=>`<option value="${esc(x.id)}">${esc(x.clients?.name||'Client')} — ${esc(x.services?.name||'Service')} · ${esc(x.renewal_date||'')}</option>`).join('')}</select>`;return `<tr><td><span class="badge">Purchase</span></td><td>${esc(r.vendors?.name||'Vendor')}</td><td>${linkControl}</td><td>${esc(r.invoice_no||'—')}</td><td>${esc(r.due_date||'—')}</td><td>${money(r.amount)}</td><td>${money(r.paid_amount)}</td><td>${money(r.amount_due)}</td><td>${Number(r.amount_due)>0?`<button class="secondary small" data-vendor-pay="${esc(r.id)}">Record payment</button>`:''} <button class="secondary small" data-fin-purchase-edit="${esc(r.id)}">Edit</button></td></tr>`}),...sales.filter(x=>x.vendor_id).map(x=>{const due=Math.max(0,Number(x.cost_amount||0)-Number(x.vendor_paid_amount||0));return `<tr><td><span class="badge">One-time licence</span></td><td>${esc(x.vendors?.name||'Vendor')}</td><td>${esc(x.clients?.name||'—')} · ${esc(x.product_name||'Licence')}</td><td>—</td><td>${esc(x.sale_date||'—')}</td><td>${money(x.cost_amount)}</td><td>${money(x.vendor_paid_amount||0)}</td><td>${money(due)}</td><td>${due>0?`<button class="secondary small" data-sale-vendor-pay="${esc(x.id)}">Record payment</button>`:`<span class="muted">Paid</span>`} <button class="secondary small" data-fin-sale-history="${esc(x.id)}">History</button></td></tr>`})].join('')||'<tr><td colspan="9" class="table-empty">No vendor payables found.</td></tr>';
  const partnerDue=partnerBalances.reduce((n,r)=>n+Number(r.amount_due||0),0);
  const partnerRows=partnerBalances.map(r=>`<tr><td>${esc(r.partner_name)}</td><td>${esc(r.client_name)} · ${esc(r.service_name||'—')}</td><td>${esc(r.renewal_date||'—')}</td><td>${money(r.cost_amount)}</td><td>${money(r.paid_amount)}</td><td>${money(r.amount_due)}</td><td>${Number(r.amount_due)>0?`<button class="secondary small" data-partner-pay="${esc(r.partner_cost_id)}">Record payment</button>`:'—'}</td></tr>`).join('')||'<tr><td colspan="7" class="table-empty">No partner costs recorded against renewals yet. Add an optional partner cost in the Renewals module.</td></tr>';

  if(dashboardIntent==='receivables'||dashboardIntent==='payables'){
   const isReceivable=dashboardIntent==='receivables';
   const title=isReceivable?'Outstanding client receivables':'Outstanding vendor payables';
   const description=isReceivable?'Only unpaid client balances are shown, with the highest outstanding amount first.':'Only unpaid vendor balances are shown, with the highest outstanding amount first.';
   const rows=isReceivable?[
    ...renewals.filter(r=>Number(r.client_due||0)>0).map(r=>({date:r.renewal_date||'',due:Number(r.client_due||0),html:`<tr><td><span class="badge">Renewal</span></td><td>${esc(r.clients?.name||'Client')}</td><td>${esc(r.services?.name||'—')}</td><td>${esc(r.renewal_date||'—')}</td><td>${money(r.selling_price)}</td><td>${money(r.client_paid)}</td><td><strong>${money(r.client_due)}</strong></td><td><button class="secondary small" data-client-pay="${esc(r.id)}">Record payment</button> <button class="secondary small" data-fin-renewal-edit="${esc(r.id)}">Edit</button></td></tr>`})),
    ...sales.map(x=>{const due=Math.max(0,Number(x.sale_amount||0)-Number(x.amount_received||0));return {date:x.sale_date||'',due,html:`<tr><td><span class="badge">One-time sale</span></td><td>${esc(x.clients?.name||'Client')}</td><td>${esc(x.product_name||'Licence')}</td><td>${esc(x.sale_date||'—')}</td><td>${money(x.sale_amount)}</td><td>${money(x.amount_received)}</td><td><strong>${money(due)}</strong></td><td><button class="secondary small" data-fin-sale-receipt="${esc(x.id)}">Record receipt</button> <button class="secondary small" data-fin-sale-history="${esc(x.id)}">History</button></td></tr>`}}).filter(x=>x.due>0)
   ]:[
    ...purchases.filter(r=>Number(r.amount_due||0)>0).map(r=>({date:r.due_date||'',due:Number(r.amount_due||0),html:`<tr><td><span class="badge">Purchase</span></td><td>${esc(r.vendors?.name||'Vendor')}</td><td>${esc(r.invoice_no||'—')}</td><td>${esc(r.due_date||'—')}</td><td>${money(r.amount)}</td><td>${money(r.paid_amount)}</td><td><strong>${money(r.amount_due)}</strong></td><td><button class="secondary small" data-vendor-pay="${esc(r.id)}">Record payment</button> <button class="secondary small" data-fin-purchase-edit="${esc(r.id)}">Edit</button></td></tr>`})),
    ...sales.filter(x=>x.vendor_id).map(x=>{const due=Math.max(0,Number(x.cost_amount||0)-Number(x.vendor_paid_amount||0));return {date:x.sale_date||'',due,html:`<tr><td><span class="badge">One-time licence</span></td><td>${esc(x.vendors?.name||'Vendor')}</td><td>${esc(x.product_name||'Licence')}</td><td>${esc(x.sale_date||'—')}</td><td>${money(x.cost_amount)}</td><td>${money(x.vendor_paid_amount||0)}</td><td><strong>${money(due)}</strong></td><td><button class="secondary small" data-fin-sale-vendor-payment="${esc(x.id)}">Record payment</button> <button class="secondary small" data-fin-sale-history="${esc(x.id)}">History</button></td></tr>`}}).filter(x=>x.due>0)
   ];
   rows.sort((a,b)=>b.due-a.due||String(a.date).localeCompare(String(b.date)));
   const headers=isReceivable?'<th>CATEGORY</th><th>CLIENT</th><th>SERVICE / PRODUCT</th><th>DATE</th><th>BILLED</th><th>RECEIVED</th><th>OUTSTANDING</th><th>ACTION</th>':'<th>CATEGORY</th><th>VENDOR</th><th>INVOICE / PRODUCT</th><th>DATE</th><th>AMOUNT</th><th>PAID</th><th>OUTSTANDING</th><th>ACTION</th>';
   root.innerHTML=`<div class="page-intro"><div><h3>${title}</h3><p>${description}</p><button type="button" class="text-action" id="clear-widget-filter">Clear filters · Show all Financials</button></div></div><section class="panel"><div class="panel-head"><div><h3>${title}</h3><p>${rows.length} unpaid ${isReceivable?'client':'vendor'} record(s), sorted by highest outstanding balance.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr>${headers}</tr></thead><tbody>${rows.map(r=>r.html).join('')||`<tr><td colspan="8" class="table-empty">No outstanding ${isReceivable?'client receivables':'vendor payables'} found.</td></tr>`}</tbody></table></div></section>`;
   $('#clear-widget-filter').onclick=()=>{dashboardIntent=null;renderCloudFinance()};
   root.querySelectorAll('[data-client-pay]').forEach(b=>b.onclick=()=>openCloudPayment('in',b.dataset.clientPay));
   root.querySelectorAll('[data-vendor-pay]').forEach(b=>b.onclick=()=>openCloudPayment('out',b.dataset.vendorPay));
   root.querySelectorAll('[data-fin-sale-receipt]').forEach(b=>b.onclick=()=>openOneTimeSalePayment(sales.find(x=>String(x.id)===String(b.dataset.finSaleReceipt)),'in',renderCloudFinance));
   root.querySelectorAll('[data-fin-sale-vendor-payment]').forEach(b=>b.onclick=()=>openOneTimeSalePayment(sales.find(x=>String(x.id)===String(b.dataset.finSaleVendorPayment)),'out',renderCloudFinance));
   root.querySelectorAll('[data-fin-sale-history]').forEach(b=>b.onclick=()=>openOneTimeSaleHistory(sales.find(x=>String(x.id)===String(b.dataset.finSaleHistory))));
   return;
  }
  const reversedPartner=new Set(partnerPayments.filter(p=>p.entry_type==='reversal').map(p=>p.reversal_of_partner_payment_id));
  const partnerHistory=partnerPayments.map(p=>{const reversal=p.entry_type==='reversal';const cost=partnerBalances.find(x=>x.partner_cost_id===p.partner_cost_id);const action=!reversal&&!reversedPartner.has(p.id)&&['owner','admin'].includes(String(window.SKAuth.membership?.role||'').toLowerCase())?`<button class="secondary small" data-partner-reverse="${esc(p.id)}">Reverse</button>`:reversedPartner.has(p.id)?'<span class="muted">Reversed</span>':'—';return `<tr><td>${esc(p.payment_date)}</td><td>${reversal?'Reversal':'Partner payment'}</td><td>${esc(cost?.partner_name||'Partner')}</td><td>${esc(p.reference||'—')}</td><td>${money(p.amount)}</td><td>${reversal?esc(p.reversal_reason||'Reversal'):action}</td></tr>`}).join('')||'<tr><td colspan="6" class="table-empty">No partner payments recorded yet.</td></tr>';
  root.innerHTML=`<div class="page-intro"><div><h3>Financial control centre</h3><p>Cloud-backed balances and immutable payment ledger for this workspace.</p></div><button class="primary" id="cloud-record-payment">＋ Record payment</button></div>
  <div class="cards">${metric('Client receivables',money(clientDue),'↓','green','Renewals and one-time sales')}${metric('Vendor payables',money(vendorDue),'↑','red','Purchases and one-time licence costs')}${metric('Net client receipts',money(incoming),'₹','','Receipts less reversals')}${metric('Net vendor payments',money(outgoing),'✓','','Payments less reversals')}</div>
  <section class="panel"><div class="panel-head"><div><h3>Payment history</h3><p>Original entries remain unchanged. Reversals are separate audit entries.</p></div><span class="badge">${payments.length+salePayments.length} entries</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>PARTY</th><th>REFERENCE</th><th>AMOUNT</th><th>ACTION</th></tr></thead><tbody>${allHistory}</tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Client receivables</h3><p>Renewals and one-time sales appear in the same register. Record receipts here; create or edit sale entries under Renewals.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>CATEGORY</th><th>CLIENT</th><th>SERVICE / PRODUCT</th><th>DATE</th><th>BILLED</th><th>RECEIVED</th><th>DUE</th><th>ACTION</th></tr></thead><tbody>${receivableRows}</tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Vendor payables</h3><p>Renewal-linked purchases and one-time licence vendor costs use the same payable and payment workflow.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>CATEGORY</th><th>VENDOR</th><th>CLIENT / SERVICE / PRODUCT</th><th>INVOICE</th><th>DATE</th><th>AMOUNT</th><th>PAID</th><th>DUE</th><th>ACTION</th></tr></thead><tbody>${payableRows}</tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Partner payables</h3><p>Renewal-level partner costs less payments already made. Outstanding total: <strong>${money(partnerDue)}</strong></p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>PARTNER</th><th>RENEWAL</th><th>DATE</th><th>COST</th><th>PAID</th><th>DUE</th><th>ACTION</th></tr></thead><tbody>${partnerRows}</tbody></table></div></section>
  <section class="panel"><div class="panel-head"><div><h3>Partner payment history</h3><p>Original partner payments are retained; reversals are separate audit entries.</p></div><span class="badge">${partnerPayments.length} entries</span></div><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>PARTNER</th><th>REFERENCE</th><th>AMOUNT</th><th>ACTION / REASON</th></tr></thead><tbody>${partnerHistory}</tbody></table></div></section>`;
  $('#cloud-record-payment').onclick=openCloudPayment;
  root.querySelectorAll('[data-fin-sale-receipt]').forEach(b=>b.onclick=()=>openOneTimeSalePayment(sales.find(x=>String(x.id)===String(b.dataset.finSaleReceipt)),'in',renderCloudFinance));
  root.querySelectorAll('[data-fin-sale-vendor-payment]').forEach(b=>b.onclick=()=>openOneTimeSalePayment(sales.find(x=>String(x.id)===String(b.dataset.finSaleVendorPayment)),'out',renderCloudFinance));
  root.querySelectorAll('[data-fin-sale-history]').forEach(b=>b.onclick=()=>openOneTimeSaleHistory(sales.find(x=>String(x.id)===String(b.dataset.finSaleHistory))));
  root.querySelectorAll('[data-cloud-reverse]').forEach(b=>b.onclick=()=>reverseCloudPayment(b.dataset.cloudReverse));
  root.querySelectorAll('[data-sale-payment-reverse]').forEach(b=>b.onclick=()=>reverseCloudSalePayment(b.dataset.salePaymentReverse));
  root.querySelectorAll('[data-client-pay]').forEach(b=>b.onclick=()=>openCloudPayment('in',b.dataset.clientPay));
  root.querySelectorAll('[data-vendor-pay]').forEach(b=>b.onclick=()=>openCloudPayment('out',b.dataset.vendorPay));
  root.querySelectorAll('[data-purchase-link]').forEach(select=>select.onchange=async()=>{if(!select.value)return;select.disabled=true;try{await window.SKFinance.linkPurchaseToRenewal(select.dataset.purchaseLink,select.value);await renderCloudFinance();}catch(error){alert(error.message||'Could not link invoice to client.');select.disabled=false;select.value='';}});
  root.querySelectorAll('[data-partner-pay]').forEach(b=>b.onclick=()=>openPartnerPayment(b.dataset.partnerPay,partnerBalances));
  root.querySelectorAll('[data-sale-client-pay]').forEach(b=>b.onclick=()=>openCloudPayment('in',b.dataset.saleClientPay,'one_time'));
  root.querySelectorAll('[data-sale-vendor-pay]').forEach(b=>b.onclick=()=>openCloudPayment('out',b.dataset.saleVendorPay,'one_time'));
  root.querySelectorAll('[data-partner-reverse]').forEach(b=>b.onclick=()=>reverseCloudPartnerPayment(b.dataset.partnerReverse));
 }catch(error){root.innerHTML=`<section class="panel"><h3>Financials could not be loaded</h3><p class="error">${esc(error.message||'Unable to load cloud financial records.')}</p><button class="secondary" id="retry-cloud-finance">Retry</button></section>`;$('#retry-cloud-finance').onclick=renderCloudFinance;}
}
async function openCloudPayment(initialDirection=null,initialTargetId=null,initialRecordType=null){
 try{
  const options=await window.SKFinance.options();
  const modal=document.createElement('div');modal.className='modal-backdrop';
  const saleRows=await window.SKSales.list();
  modal.innerHTML=`<div class="modal"><h3>Record payment</h3><p>Choose the transaction category first. One-time licence receipts and vendor payments are kept separate from recurring renewals.</p><form id="cloud-payment-form"><div class="form-grid">
  <div class="form-field"><label>Payment category</label><select class="field" name="recordType" id="cloud-payment-type"><option value="recurring">Recurring renewal / purchase</option><option value="one_time">One-time sale / licence</option></select></div>
  <div class="form-field"><label>Direction</label><select class="field" name="direction" id="cloud-payment-direction"><option value="in">Received from client</option><option value="out">Paid to vendor</option></select></div>
  <div class="form-field" style="grid-column:1/-1"><label>Related outstanding record</label><select class="field" name="targetId" id="cloud-payment-target" required></select><small class="muted" id="cloud-payment-hint"></small></div>
  <div class="form-field"><label>Amount (₹)</label><input class="field" name="amount" type="number" min="0.01" step="0.01" required></div>
  <div class="form-field"><label>Payment date</label><input class="field" name="paymentDate" type="date" value="${localDateISO()}" required></div>
  <div class="form-field"><label>Reference</label><input class="field" name="reference" maxlength="160"></div><div class="form-field"><label>Notes</label><input class="field" name="notes" maxlength="500"></div>
  </div><div class="modal-actions"><button type="button" class="secondary" id="cloud-payment-cancel">Cancel</button><button class="primary" id="cloud-payment-save">Save payment</button></div></form></div>`;
  $('#modal-root').append(modal);$('#cloud-payment-cancel').onclick=()=>modal.remove();
  const type=modal.querySelector('#cloud-payment-type'),dir=modal.querySelector('#cloud-payment-direction'),target=modal.querySelector('#cloud-payment-target'),hint=modal.querySelector('#cloud-payment-hint'),amount=modal.querySelector('[name="amount"]');
  if(initialDirection)dir.value=initialDirection;
  if(initialRecordType)type.value=initialRecordType;
  function fill(){
   let rows=[];
   if(type.value==='one_time'){
    rows=saleRows.filter(r=>dir.value==='in'?Number(r.sale_amount)>Number(r.amount_received||0):!!r.vendor_id&&Number(r.cost_amount)>Number(r.vendor_paid_amount||0));
    target.innerHTML=rows.map(r=>{const due=dir.value==='in'?Number(r.sale_amount)-Number(r.amount_received||0):Number(r.cost_amount)-Number(r.vendor_paid_amount||0);const party=dir.value==='in'?(r.clients?.name||'Client'):(r.vendors?.name||'Vendor');return `<option value="${esc(r.id)}">${esc(party)} — ${esc(r.product_name)} · Due ${money(due)}</option>`}).join('')||'<option value="">No outstanding one-time sales for this direction</option>';
    hint.textContent='One-time payments are recorded against the selected sale and never enter recurring renewal forecasts.';
   }else{
    rows=dir.value==='in'?options.renewals:options.purchases;
    target.innerHTML=rows.map(r=>{const name=dir.value==='in'?`${r.clients?.name||'Client'} — ${r.services?.name||'Service'}`:`${r.vendors?.name||'Vendor'} — ${r.invoice_no||'Purchase'}`;const due=dir.value==='in'?r.client_due:r.amount_due;return `<option value="${esc(r.id)}">${esc(name)} · Due ${money(due)}</option>`}).join('')||'<option value="">No outstanding recurring records for this direction</option>';
    hint.textContent='Recurring payments update the linked renewal or purchase record.';
   }
   target.disabled=rows.length===0;modal.querySelector('#cloud-payment-save').disabled=rows.length===0;
   // Always derive the limit from the ACTUALLY SELECTED record. Using rows[0]
   // here caused a valid larger balance to inherit the first row's smaller cap.
   if(initialTargetId&&rows.some(r=>String(r.id)===String(initialTargetId)))target.value=initialTargetId;
   syncSelectedBalance(rows);
  }
  function getSelectedDue(rows){
   const r=rows.find(x=>String(x.id)===String(target.value));
   if(!r)return 0;
   if(type.value==='one_time')return Math.max(0,dir.value==='in'?Number(r.sale_amount||0)-Number(r.amount_received||0):Number(r.cost_amount||0)-Number(r.vendor_paid_amount||0));
   return Math.max(0,Number(dir.value==='in'?r.client_due:r.amount_due)||0);
  }
  function syncSelectedBalance(rows){
   const due=getSelectedDue(rows);
   amount.max=due>0?due.toFixed(2):'0.00';
   amount.setAttribute('aria-label',`Payment amount, maximum ${due.toFixed(2)} rupees`);
   hint.textContent=due>0?`Selected record outstanding balance: ${money(due)}. You can record a partial payment up to this amount.`:'No outstanding balance is available for the selected record.';
   if(amount.value&&Number(amount.value)>due)amount.value='';
  }
  function currentRows(){return type.value==='one_time'?saleRows:(dir.value==='in'?options.renewals:options.purchases)}
  type.onchange=()=>{initialTargetId=null;fill()};dir.onchange=()=>{initialTargetId=null;fill()};target.onchange=()=>syncSelectedBalance(currentRows());fill();
  modal.querySelector('#cloud-payment-form').onsubmit=async e=>{e.preventDefault();const submit=modal.querySelector('#cloud-payment-save');const data=Object.fromEntries(new FormData(e.target));const due=getSelectedDue(currentRows());const entered=Number(data.amount);
   if(!Number.isFinite(entered)||entered<=0){alert('Enter a valid payment amount.');return;}
   if(entered>due+0.0001){alert(`Payment exceeds the selected record's outstanding balance of ${money(due)}.`);return;}
   submit.disabled=true;submit.textContent='Saving…';try{if(data.recordType==='one_time')await window.SKSales.recordPayment({saleId:data.targetId,direction:data.direction,amount:data.amount,paymentDate:data.paymentDate,reference:data.reference,notes:data.notes});else await window.SKFinance.record(data);modal.remove();await renderCloudFinance();}catch(err){alert(err.message||'Payment was not recorded.');submit.disabled=false;submit.textContent='Save payment';}};
 }catch(error){alert(error.message||'Unable to load payment options.');}
}
async function reverseCloudSalePayment(paymentId){
 const reason=prompt('Enter the reason for reversing this one-time sale payment (3–500 characters):');if(reason===null)return;
 if(reason.trim().length<3||reason.trim().length>500)return alert('Enter a reason between 3 and 500 characters.');
 if(!confirm('This creates a separate reversal entry and updates the one-time sale balance. The original payment is retained. Continue?'))return;
 try{await window.SKSales.reversePayment({paymentId,reversalDate:localDateISO(),reason});await renderCloudFinance();}catch(error){alert(error.message||'One-time sale payment reversal failed.');}
}

async function reverseCloudPayment(paymentId){
 const reason=prompt('Enter the reason for reversing this payment (3–500 characters):');if(reason===null)return;
 if(reason.trim().length<3||reason.trim().length>500)return alert('Enter a reason between 3 and 500 characters.');
 if(!confirm('This creates a separate reversal entry and updates the cloud balance. The original payment is retained. Continue?'))return;
 try{await window.SKFinance.reverse({paymentId,reversalDate:localDateISO(),reason});await renderCloudFinance();}catch(error){alert(error.message||'Payment reversal failed.');}
}

async function openPartnerPayment(partnerCostId,balances){
 const row=balances.find(x=>x.partner_cost_id===partnerCostId);if(!row)return;
 const modal=document.createElement('div');modal.className='modal-backdrop';
 modal.innerHTML=`<div class="modal"><h3>Record partner payment</h3><p>${esc(row.partner_name)} · ${esc(row.client_name)} / ${esc(row.service_name||'Renewal')}<br>Outstanding partner payable: <strong>${money(row.amount_due)}</strong></p><form id="partner-payment-form"><div class="form-grid"><div class="form-field"><label>Amount (₹) *</label><input class="field" name="amount" type="number" min="0.01" max="${Number(row.amount_due)}" step="0.01" required></div><div class="form-field"><label>Payment date *</label><input class="field" name="paymentDate" type="date" value="${localDateISO()}" required></div><div class="form-field"><label>Reference</label><input class="field" name="reference" maxlength="160"></div><div class="form-field"><label>Notes</label><input class="field" name="notes" maxlength="500"></div></div><div class="modal-actions"><button type="button" class="secondary" id="partner-payment-cancel">Cancel</button><button class="primary" id="partner-payment-save">Save partner payment</button></div></form></div>`;
 $('#modal-root').append(modal);modal.querySelector('#partner-payment-cancel').onclick=()=>modal.remove();
 modal.querySelector('#partner-payment-form').onsubmit=async e=>{e.preventDefault();const btn=modal.querySelector('#partner-payment-save');btn.disabled=true;try{const data=Object.fromEntries(new FormData(e.target));data.partnerCostId=partnerCostId;await window.SKFinance.recordPartnerPayment(data);modal.remove();await renderCloudFinance();}catch(err){alert(err.message||'Partner payment was not recorded.');btn.disabled=false;}};
}
async function reverseCloudPartnerPayment(paymentId){
 const reason=prompt('Enter the reason for reversing this partner payment (3–500 characters):');if(reason===null)return;if(reason.trim().length<3||reason.trim().length>500)return alert('Enter a reason between 3 and 500 characters.');
 if(!confirm('This creates a separate partner-payment reversal entry. The original payment is retained. Continue?'))return;
 try{await window.SKFinance.reversePartnerPayment({paymentId,reversalDate:localDateISO(),reason});await renderCloudFinance();}catch(err){alert(err.message||'Partner payment reversal failed.');}
}

async function renderCloudExpenses(){
 const root=$('#content');root.innerHTML='<section class="panel"><p class="muted">Loading operating expenses from your Supabase workspace…</p></section>';
 try{
  const rows=await window.SKExpenses.list();
  const draw=list=>{root.querySelector('#cloud-expense-table').innerHTML=list.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>CATEGORY</th><th>DESCRIPTION</th><th>AMOUNT</th><th>STATUS</th><th>MANAGE</th></tr></thead><tbody>${list.map(r=>`<tr><td>${esc(r.expense_date)}</td><td>${esc(r.category)}</td><td>${esc(r.description||'—')}</td><td>${money(r.amount)}</td><td>${esc(r.status)}</td><td class="row-actions"><button class="secondary small" data-expense-edit="${esc(r.id)}">Edit</button> <button class="danger small" data-expense-delete="${esc(r.id)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No cloud expenses yet. Add your first expense.</div>';wire(list);};
  root.innerHTML=`<div class="page-intro"><div><h3>Expenses</h3><p>Operating expenses are stored in your authenticated Supabase workspace and shared across signed-in devices.</p></div><div class="actions"><button class="primary" id="cloud-expense-add">＋ Add expense</button></div></div><div class="panel"><div class="toolbar"><input class="search" id="cloud-expense-search" placeholder="Search date, category or description…"><span class="badge">${rows.length} cloud records</span></div><div id="cloud-expense-table"></div></div>`;
  function wire(list){root.querySelectorAll('[data-expense-edit]').forEach(b=>b.onclick=()=>openCloudExpense(list.find(x=>x.id===b.dataset.expenseEdit)));root.querySelectorAll('[data-expense-delete]').forEach(b=>b.onclick=async()=>{const r=list.find(x=>x.id===b.dataset.expenseDelete);if(!r||!confirm(`Delete expense “${r.category} — ${r.description||r.expense_date}” from this workspace?`))return;try{await window.SKExpenses.remove(r.id);await renderCloudExpenses();}catch(e){alert(e.message||'Expense could not be deleted.')}})}
  draw(rows);root.querySelector('#cloud-expense-add').onclick=()=>openCloudExpense(null);root.querySelector('#cloud-expense-search').oninput=e=>{const q=e.target.value.trim().toLowerCase();draw(rows.filter(r=>[r.expense_date,r.category,r.description,r.status].some(v=>String(v||'').toLowerCase().includes(q))))};
 }catch(e){root.innerHTML=`<section class="panel"><h3>Cloud expenses unavailable</h3><p class="error">${esc(e.message||'Unable to load workspace expenses.')}</p><button class="secondary" id="expense-retry">Retry</button></section>`;root.querySelector('#expense-retry').onclick=()=>renderCloudExpenses();}
}
function openCloudExpense(record){
 const modal=document.createElement('div');modal.className='modal-backdrop';
 modal.innerHTML=`<div class="modal"><h3>${record?'Edit expense':'Add expense'}</h3><p>Saved in your authenticated SK Infoworks workspace.</p><form id="cloud-expense-form"><div class="form-grid"><div class="form-field"><label>Expense date *</label><input class="field" type="date" name="expense_date" required value="${esc(record?.expense_date||localDateISO())}"></div><div class="form-field"><label>Category *</label><input class="field" name="category" maxlength="100" required value="${esc(record?.category||'')}"></div><div class="form-field"><label>Description</label><input class="field" name="description" maxlength="240" value="${esc(record?.description||'')}"></div><div class="form-field"><label>Amount (₹) *</label><input class="field" type="number" name="amount" min="0.01" step="0.01" required value="${esc(record?.amount??'')}"></div><div class="form-field"><label>Payment status</label><select class="field" name="status"><option ${(!record||record.status==='Paid')?'selected':''}>Paid</option><option ${record?.status==='Outstanding'?'selected':''}>Outstanding</option></select></div><div class="form-field" style="grid-column:1/-1"><label>Notes</label><textarea class="field" name="notes" maxlength="1000">${esc(record?.notes||'')}</textarea></div></div><div class="modal-actions"><button type="button" class="secondary" id="cloud-expense-cancel">Cancel</button><button class="primary" id="cloud-expense-save">${record?'Save changes':'Save expense'}</button></div></form></div>`;
 $('#modal-root').append(modal);modal.querySelector('#cloud-expense-cancel').onclick=()=>modal.remove();modal.querySelector('#cloud-expense-form').onsubmit=async e=>{e.preventDefault();const btn=modal.querySelector('#cloud-expense-save');btn.disabled=true;try{const data=Object.fromEntries(new FormData(e.target));if(record)await window.SKExpenses.update(record.id,data);else await window.SKExpenses.create(data);modal.remove();await renderCloudExpenses();}catch(err){alert(err.message||'Expense could not be saved.');btn.disabled=false;}};
}

async function renderCloudReports(root,localExpenses){
 root.innerHTML='<section class="panel"><p class="muted">Loading cloud-backed reports…</p></section>';
 try{
  const [balances,payments,renewalRows,cloudExpenseRows,sales,salePayments]=await Promise.all([window.SKFinance.listBalances(),window.SKFinance.listPayments(),window.SKRenewals.list(),window.SKExpenses.list(),window.SKSales.list(),window.SKSales.listPayments()]);
  const renewals=renewalRows.map(r=>({id:r.id,clientName:r.client_name,serviceName:r.service_name,renewalDate:r.renewal_date,billingCycle:r.billing_cycle,serviceStartDate:r.service_start_date,sellingPrice:Number(r.selling_price||0),purchaseCost:Number(r.vendor_cost||0),installationCharge:Number(r.installation_charge||0),installationCost:Number(r.installation_cost||0),partnerCost:Number(r.partner?.amount||0),clientPaid:Number((balances.renewals||[]).find(x=>String(x.id)===String(r.id))?.client_paid||0)}));
  const purchases=(balances.purchases||[]).map(r=>({id:r.id,vendorName:r.vendors?.name||'Unassigned vendor',invoiceNo:r.invoice_no||'',date:r.invoice_date||r.due_date||'',amount:Number(r.amount||0),paidAmount:Number(r.paid_amount||0)}));
  const ledger=(payments||[]).map(p=>({id:p.id,date:p.payment_date,direction:p.direction,entryType:p.entry_type==='reversal'?'reversal':'payment',originalDirection:p.direction,targetStore:p.direction==='in'?'renewals':'purchases',targetId:p.direction==='in'?p.renewal_id:p.purchase_id,amount:Number(p.amount||0),reference:p.reference||''}));
  const cloudExpenses=(cloudExpenseRows||[]).map(x=>({id:x.id,date:x.expense_date,category:x.category,description:x.description||'',amount:Number(x.amount||0),status:x.status||'Paid'}));
  const oneTimeSales=(sales||[]).map(x=>({id:x.id,saleDate:x.sale_date,receivedDate:x.received_date,saleAmount:Number(x.sale_amount||0),costAmount:Number(x.cost_amount||0),amountReceived:Number(x.amount_received||0),vendorPaidAmount:Number(x.vendor_paid_amount||0),productName:x.product_name,clientName:x.clients?.name||'—',vendorName:x.vendors?.name||'—'}));
  const saleLedger=(salePayments||[]).map(p=>({id:p.id,date:p.payment_date,direction:p.direction,entryType:p.entry_type,originalDirection:p.direction,targetStore:'one_time_sales',targetId:p.sale_id,amount:Number(p.amount||0),reference:p.reference||''}));
  const d={clients:[],renewals,purchases,payments:[...ledger,...saleLedger],expenses:cloudExpenses,sales:oneTimeSales};
  root.innerHTML=reportsPage(d);wirePage();
  const statementMonth=$('#statement-month');if(statementMonth)statementMonth.onchange=()=>{$('#monthly-statement-holder').innerHTML=monthlyStatementMarkup(statementMonth.value,d)};
  const clientSelect=$('#client-statement-select');if(clientSelect)clientSelect.onchange=()=>{$('#client-statement-holder').innerHTML=clientAccountStatementMarkup(clientSelect.value,d)};
  const vendorSelect=$('#vendor-statement-select');if(vendorSelect)vendorSelect.onchange=()=>{$('#vendor-statement-holder').innerHTML=vendorAccountStatementMarkup(vendorSelect.value,d)};
 }catch(error){root.innerHTML=`<section class="panel"><h3>Reports could not be loaded</h3><p class="error">${esc(error.message||'Unable to load workspace report data.')}</p><button class="secondary" id="retry-cloud-reports">Retry</button></section>`;$('#retry-cloud-reports').onclick=()=>renderCloudReports(root,localExpenses);}
}

function calculatePaymentReconciliation(renewals,purchases,payments){
 const ledgerByTarget=new Map();
 payments.forEach(payment=>{
  const store=payment.targetStore;
  if(!['renewals','purchases'].includes(store))return;
  const key=`${store}:${String(payment.targetId)}`;
  const row=ledgerByTarget.get(key)||{netCents:0,entries:0};
  const amount=toCents(payment.amount);
  if(!Number.isSafeInteger(amount)||amount<0)return;
  const effectiveDirection=payment.entryType==='reversal'?payment.originalDirection:payment.direction;
  const sign=payment.entryType==='reversal'?-1:1;
  if((store==='renewals'&&effectiveDirection==='in')||(store==='purchases'&&effectiveDirection==='out'))row.netCents+=sign*amount;
  row.entries++;
  ledgerByTarget.set(key,row);
 });
 const result=[];
 const add=(store,records)=>records.forEach(record=>{
  const key=`${store}:${String(record.id)}`;
  const ledger=ledgerByTarget.get(key)||{netCents:0,entries:0};
  const balanceCents=toCents(store==='renewals'?record.clientPaid||0:record.paidAmount||0);
  const safeBalance=Number.isSafeInteger(balanceCents)?balanceCents:0;
  const difference=safeBalance-ledger.netCents;
  result.push({recordType:store==='renewals'?'Client renewal':'Vendor purchase',recordId:String(record.id).slice(0,8),party:store==='renewals'?(record.clientName||'Unassigned client'):(record.vendorName||'Unassigned vendor'),reference:store==='renewals'?(record.serviceName||'Renewal'):(record.invoiceNo||'Purchase'),recordedPaid:safeBalance/100,ledgerNet:ledger.netCents/100,difference:difference/100,entries:ledger.entries,status:difference===0?'Matched':ledger.entries===0?'No ledger entries':'Mismatch'});
 });
 add('renewals',renewals);add('purchases',purchases);
 return result.sort((a,b)=>Math.abs(b.difference)-Math.abs(a.difference)||a.party.localeCompare(b.party));
}
function calculateMonthlyFinancialStatement(month,d){
 const inMonth=value=>String(value||'').slice(0,7)===month;
 const total=(rows,key)=>rows.filter(r=>inMonth(r[key])).reduce((n,r)=>n+toCents(r.amount||0),0);
 const firstReceiptByRenewal=new Map();
 d.payments.filter(p=>p.targetStore==='renewals'&&p.direction==='in'&&p.entryType!=='reversal').forEach(p=>{const key=String(p.targetId),date=String(p.date||'');if(date&&(!firstReceiptByRenewal.has(key)||date<firstReceiptByRenewal.get(key)))firstReceiptByRenewal.set(key,date)});
 const currentMonth=new Date().toISOString().slice(0,7);
 const monthRenewals=d.renewals.filter(r=>r.billingCycle!=='One-time'&&(month>currentMonth?inMonth(r.renewalDate):inMonth(firstReceiptByRenewal.get(String(r.id)))));
 const billed=monthRenewals.reduce((n,r)=>n+toCents(r.sellingPrice||0),0);
 const renewalVendorCost=monthRenewals.reduce((n,r)=>n+toCents(r.purchaseCost||0),0);
 const partnerCost=monthRenewals.reduce((n,r)=>n+toCents(r.partnerCost||0),0);
 // Installation is recognised once in the month the first client receipt for that renewal is recorded,
 // never in the future recurring-renewal forecast.
 const installByRenewal=new Map();
 d.payments.filter(p=>p.targetStore==='renewals'&&p.direction==='in'&&p.entryType!=='reversal').forEach(p=>{
  const key=String(p.targetId);const old=installByRenewal.get(key);if(!old||String(p.date)<old)installByRenewal.set(key,String(p.date));
 });
 const installations=d.renewals.filter(r=>Number(r.installationCharge||0)!==0||Number(r.installationCost||0)!==0).filter(r=>inMonth(installByRenewal.get(String(r.id))));
 const installationCharge=installations.reduce((n,r)=>n+toCents(r.installationCharge||0),0);
 const installationCost=installations.reduce((n,r)=>n+toCents(r.installationCost||0),0);
 const monthSales=(d.sales||[]).filter(r=>inMonth(r.saleDate));
 const licenceSales=monthSales.reduce((n,r)=>n+toCents(r.saleAmount||0),0);
 const licenceCost=monthSales.reduce((n,r)=>n+toCents(r.costAmount||0),0);
 const operatingExpenses=total(d.expenses,'date');
 let receipts=0,vendorPayments=0;
 d.payments.filter(p=>inMonth(p.date)).forEach(p=>{const cents=toCents(p.amount||0),sign=p.entryType==='reversal'?-1:1;const direction=p.entryType==='reversal'?p.originalDirection:p.direction;if(direction==='in')receipts+=sign*cents;else if(direction==='out')vendorPayments+=sign*cents;});
 const licenceReceipts=d.payments.filter(p=>p.targetStore==='one_time_sales'&&p.direction==='in'&&inMonth(p.date)).reduce((n,p)=>n+(p.entryType==='reversal'?-1:1)*toCents(p.amount||0),0);
 const licenceVendorPayments=d.payments.filter(p=>p.targetStore==='one_time_sales'&&p.direction==='out'&&inMonth(p.date)).reduce((n,p)=>n+(p.entryType==='reversal'?-1:1)*toCents(p.amount||0),0);
 const vendorInvoices=d.purchases.filter(p=>inMonth(p.date)).reduce((n,p)=>n+toCents(p.amount||0),0);
 const recurringResult=billed-renewalVendorCost-partnerCost;
 const installationMargin=installationCharge-installationCost;
 const licenceMargin=licenceSales-licenceCost;
 const estimatedResult=recurringResult+installationMargin+licenceMargin-operatingExpenses;
 // Future forecast deliberately contains recurring subscriptions only.
 const recurringForecast=monthRenewals.reduce((n,r)=>n+toCents(r.sellingPrice||0)-toCents(r.purchaseCost||0)-toCents(r.partnerCost||0),0);
 return {month,billed,renewalVendorCost,partnerCost,operatingExpenses,estimatedResult,recurringResult,installationCharge,installationCost,installationMargin,licenceSales,licenceCost,licenceMargin,licenceReceipts,licenceVendorPayments,receipts,vendorPayments,netCash:receipts-vendorPayments,vendorInvoices,recurringForecast,installationCount:installations.length};
}
function monthlyStatementMarkup(month,d){
 const r=calculateMonthlyFinancialStatement(month,d);
 const line=(label,value,cls='')=>`<div class="balance-line"><span>${label}</span><strong class="${cls}">${money(value/100)}</strong></div>`;
 return `<div class="section-grid"><div class="info-card"><h4>Monthly company profit — ${esc(month)}</h4><div class="table-wrap"><table class="data-table"><thead><tr><th>PROFIT CATEGORY</th><th>REVENUE</th><th>COST</th><th>NET PROFIT</th></tr></thead><tbody><tr><td>Recurring renewals</td><td>${money(r.billed/100)}</td><td>${money((r.renewalVendorCost+r.partnerCost)/100)}</td><td>${money(r.recurringResult/100)}</td></tr><tr><td>Installation (one-time)</td><td>${money(r.installationCharge/100)}</td><td>${money(r.installationCost/100)}</td><td>${money(r.installationMargin/100)}</td></tr><tr><td>One-time licence / product sales</td><td>${money(r.licenceSales/100)}</td><td>${money(r.licenceCost/100)}</td><td>${money(r.licenceMargin/100)}</td></tr><tr><td>Operating expenses</td><td>—</td><td>${money(r.operatingExpenses/100)}</td><td>${money(-r.operatingExpenses/100)}</td></tr></tbody></table></div><div class="balance-foot"><b>Overall estimated company profit</b><strong class="${r.estimatedResult>=0?'green-text':'red-text'}">${money(r.estimatedResult/100)}</strong></div></div><div class="info-card"><h4>Cash movement — ${esc(month)}</h4>${line('Client receipts (net of reversals)',r.receipts,'green-text')}${line('Vendor payments (net of reversals)',-r.vendorPayments,'red-text')}<div class="balance-foot"><b>Net cash movement</b><strong class="${r.netCash>=0?'green-text':'red-text'}">${money(r.netCash/100)}</strong></div></div><div class="info-card"><h4>Recurring renewal forecast</h4>${line('Expected client renewal amount',r.billed,'green-text')}${line('Expected vendor cost',-r.renewalVendorCost,'red-text')}${line('Expected partner cost',-r.partnerCost,'red-text')}<div class="balance-foot"><b>Expected recurring margin</b><strong class="${r.recurringForecast>=0?'green-text':'red-text'}">${money(r.recurringForecast/100)}</strong></div><p class="muted">Excludes installation and one-time licence/product sales.</p></div><div class="info-card"><h4>Other records</h4>${line('Installation records recognised',r.installationCount)}${line('Vendor purchase invoices',r.vendorInvoices)}<p class="muted">Installation is recognised in the first client receipt month. Vendor invoices are not deducted twice.</p></div></div>`;
}
function calculateClientAccountStatement(clientName,d){
 const records=d.renewals.filter(r=>String(r.clientName||'Unassigned client')===clientName);
 const sales=(d.sales||[]).filter(r=>String(r.clientName||'Unassigned client')===clientName);
 const renewalIds=new Set(records.map(r=>String(r.id))),saleIds=new Set(sales.map(r=>String(r.id)));
 const lines=[];
 records.forEach(r=>lines.push({date:String(r.renewalDate||''),sort:0,type:'Renewal invoice',reference:`${r.serviceName||'Renewal'} (#${r.id})`,debit:toCents(r.sellingPrice||0),credit:0}));
 sales.forEach(r=>lines.push({date:String(r.saleDate||''),sort:0,type:'One-time sale',reference:`${r.productName||'Licence'} (#${r.id})`,debit:toCents(r.saleAmount||0),credit:0}));
 d.payments.filter(p=>(p.targetStore==='renewals'&&renewalIds.has(String(p.targetId)))||(p.targetStore==='one_time_sales'&&saleIds.has(String(p.targetId)))).forEach(p=>{const reversal=p.entryType==='reversal';lines.push({date:String(p.date||''),sort:reversal?2:1,type:reversal?'Receipt reversal':'Client receipt',reference:p.reference||`Payment #${p.id}`,debit:reversal?toCents(p.amount||0):0,credit:reversal?0:toCents(p.amount||0)})});
 lines.sort((a,b)=>a.date.localeCompare(b.date)||a.sort-b.sort||String(a.reference).localeCompare(String(b.reference)));
 let balance=0;const statement=lines.map(x=>{balance+=x.debit-x.credit;return {...x,balance}});
 const billed=records.reduce((n,r)=>n+toCents(r.sellingPrice||0),0)+sales.reduce((n,r)=>n+toCents(r.saleAmount||0),0);
 const ledgerReceipts=d.payments.filter(p=>(p.targetStore==='renewals'&&renewalIds.has(String(p.targetId)))||(p.targetStore==='one_time_sales'&&saleIds.has(String(p.targetId)))).reduce((n,p)=>n+(p.entryType==='reversal'?-1:1)*toCents(p.amount||0),0);
 const recordedPaid=records.reduce((n,r)=>n+toCents(r.clientPaid||0),0)+sales.reduce((n,r)=>n+toCents(r.amountReceived||0),0);
 return {clientName,records:records.length+sales.length,lines:statement,billed,ledgerReceipts,recordedPaid,ledgerMismatch:records.length+sales.length>0&&ledgerReceipts!==recordedPaid,outstanding:Math.max(0,billed-ledgerReceipts),balance};
}
function clientAccountStatementMarkup(clientName,d){
 if(!clientName)return '<div class="table-empty">Select a client to view their account statement.</div>';
 const r=calculateClientAccountStatement(clientName,d);
 if(!r.records)return '<div class="table-empty">No billing records found for this client.</div>';
 const rows=r.lines.map(x=>`<tr><td>${esc(x.date||'Undated')}</td><td>${esc(x.type)}</td><td>${esc(x.reference)}</td><td>${x.debit?money(x.debit/100):'—'}</td><td>${x.credit?money(x.credit/100):'—'}</td><td>${money(x.balance/100)}</td></tr>`).join('');
 return `<div class="cards">${metric('Total billing',money(r.billed/100),'₹','green','Renewals and one-time sales')}${metric('Net receipts',money(r.ledgerReceipts/100),'↓','green','Receipts less reversals')}${metric('Ledger outstanding',money(r.outstanding/100),'₹','amber','Billing less net receipts')}</div><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>REFERENCE</th><th>DEBIT</th><th>CREDIT</th><th>RUNNING BALANCE</th></tr></thead><tbody>${rows||'<tr><td colspan="6">No statement entries.</td></tr>'}</tbody></table></div>${r.ledgerMismatch?`<p class="warning-text">Review required: recorded paid balance (${money(r.recordedPaid/100)}) differs from net payment ledger receipts (${money(r.ledgerReceipts/100)}). Older records may not have opening ledger entries.</p>`:''}<p class="muted">This statement includes renewal invoices, one-time sales and their linked client receipts/reversals. It does not include quotes, tax invoices, credit notes or unlinked/manual receipts.</p>`;
}


function calculateVendorAccountStatement(vendorName,d){
 const records=d.purchases.filter(r=>String(r.vendorName||'Unassigned vendor')===vendorName);
 const sales=(d.sales||[]).filter(r=>String(r.vendorName||'Unassigned vendor')===vendorName);
 const ids=new Set(records.map(r=>String(r.id))),saleIds=new Set(sales.map(r=>String(r.id)));
 const lines=[];
 records.forEach(r=>lines.push({date:String(r.date||''),sort:0,type:'Purchase invoice',reference:`${r.invoiceNo||'Purchase'} (#${r.id})`,debit:0,credit:toCents(r.amount||0)}));
 sales.forEach(r=>lines.push({date:String(r.saleDate||''),sort:0,type:'One-time licence purchase',reference:`${r.productName||'Licence'} (#${r.id})`,debit:0,credit:toCents(r.costAmount||0)}));
 d.payments.filter(p=>(p.targetStore==='purchases'&&ids.has(String(p.targetId)))||(p.targetStore==='one_time_sales'&&saleIds.has(String(p.targetId))&&((p.entryType==='reversal'?p.originalDirection:p.direction)==='out'))).forEach(p=>{
  const reversal=p.entryType==='reversal';
  lines.push({date:String(p.date||''),sort:reversal?2:1,type:reversal?'Payment reversal':'Vendor payment',reference:p.reference||`Payment #${p.id}`,debit:reversal?0:toCents(p.amount||0),credit:reversal?toCents(p.amount||0):0});
 });
 lines.sort((a,b)=>a.date.localeCompare(b.date)||a.sort-b.sort||String(a.reference).localeCompare(String(b.reference)));
 let balance=0;const statement=lines.map(x=>{balance+=x.credit-x.debit;return {...x,balance}});
 const invoiced=records.reduce((n,r)=>n+toCents(r.amount||0),0)+sales.reduce((n,r)=>n+toCents(r.costAmount||0),0);
 const ledgerPayments=d.payments.filter(p=>(p.targetStore==='purchases'&&ids.has(String(p.targetId)))||(p.targetStore==='one_time_sales'&&saleIds.has(String(p.targetId))&&((p.entryType==='reversal'?p.originalDirection:p.direction)==='out'))).reduce((n,p)=>n+(p.entryType==='reversal'?-1:1)*toCents(p.amount||0),0);
 const recordedPaid=records.reduce((n,r)=>n+toCents(r.paidAmount||0),0)+sales.reduce((n,r)=>n+toCents(r.vendorPaidAmount||0),0);
 return {vendorName,records:records.length+sales.length,lines:statement,invoiced,ledgerPayments,recordedPaid,ledgerMismatch:records.length+sales.length>0&&recordedPaid!==ledgerPayments,outstanding:Math.max(0,invoiced-ledgerPayments),balance};
}
function vendorAccountStatementMarkup(vendorName,d){
 if(!vendorName)return '<div class="table-empty">Select a vendor to view their account statement.</div>';
 const r=calculateVendorAccountStatement(vendorName,d);
 if(!r.records)return '<div class="table-empty">No purchase invoices found for this vendor.</div>';
 const rows=r.lines.map(x=>`<tr><td>${esc(x.date||'Undated')}</td><td>${esc(x.type)}</td><td>${esc(x.reference)}</td><td>${x.debit?money(x.debit/100):'—'}</td><td>${x.credit?money(x.credit/100):'—'}</td><td>${money(x.balance/100)}</td></tr>`).join('');
 return `<div class="cards">${metric('Total invoices',money(r.invoiced/100),'₹','red','Purchase invoices')}${metric('Net payments',money(r.ledgerPayments/100),'↓','green','Payments less reversals')}${metric('Ledger payable',money(r.outstanding/100),'₹','amber','Invoices less net payments')}</div><div class="table-wrap"><table class="data-table"><thead><tr><th>DATE</th><th>TYPE</th><th>REFERENCE</th><th>DEBIT</th><th>CREDIT</th><th>RUNNING BALANCE</th></tr></thead><tbody>${rows||'<tr><td colspan="6">No statement entries.</td></tr>'}</tbody></table></div>${r.ledgerMismatch?`<p class="warning-text">Review required: recorded paid balance (${money(r.recordedPaid/100)}) differs from net payment ledger payments (${money(r.ledgerPayments/100)}). Older records may not have opening ledger entries.</p>`:''}<p class="muted">This statement includes purchase invoices, one-time licence purchase costs and their linked vendor payments/reversals. It excludes unlinked/manual payments, supplier credit notes and tax adjustments.</p>`;
}

function reportsPage(d){
 const reconciliation=calculatePaymentReconciliation(d.renewals,d.purchases,d.payments);
 const saleReconciliation=(d.sales||[]).flatMap(x=>{const rows=(d.payments||[]).filter(p=>p.targetStore==='one_time_sales'&&String(p.targetId)===String(x.id));const net=direction=>rows.filter(p=>(p.entryType==='reversal'?p.originalDirection:p.direction)===direction).reduce((n,p)=>n+(p.entryType==='reversal'?-1:1)*Number(p.amount||0),0);const clientNet=net('in'),vendorNet=net('out'),clientRecorded=Number(x.amountReceived||0),vendorRecorded=Number(x.vendorPaidAmount||0);return [{recordType:'One-time sale · client',recordId:String(x.id).slice(0,8),party:x.clientName||'Client',reference:x.productName||'Licence',recordedPaid:clientRecorded,ledgerNet:clientNet,difference:clientRecorded-clientNet,entries:rows.filter(p=>(p.entryType==='reversal'?p.originalDirection:p.direction)==='in').length,status:clientRecorded===clientNet?'Matched':'Review'},{recordType:'One-time sale · vendor',recordId:String(x.id).slice(0,8),party:x.vendorName||'Vendor',reference:x.productName||'Licence',recordedPaid:vendorRecorded,ledgerNet:vendorNet,difference:vendorRecorded-vendorNet,entries:rows.filter(p=>(p.entryType==='reversal'?p.originalDirection:p.direction)==='out').length,status:vendorRecorded===vendorNet?'Matched':'Review'}]});
 reconciliation.push(...saleReconciliation);
 const mismatchCount=reconciliation.filter(x=>x.status!=='Matched').length;
 const sum=(rows,key)=>rows.reduce((total,row)=>total+Number(row[key]||0),0);
 const sales=d.sales||[];
 const billed=sum(d.renewals,'sellingPrice'),purchaseCost=sum(d.renewals,'purchaseCost'),partnerCost=sum(d.renewals,'partnerCost'),purchaseInvoices=sum(d.purchases,'amount');
 const oneTimeSaleValue=sum(sales,'saleAmount'),oneTimePurchaseCost=sum(sales,'costAmount'),oneTimeMargin=oneTimeSaleValue-oneTimePurchaseCost;
 const received=sumPaymentDirection(d.payments,'in'),vendorPaid=sumPaymentDirection(d.payments,'out');
 const expenses=sum(d.expenses,'amount');
 const saleNetById=new Map();
 d.payments.filter(p=>p.targetStore==='one_time_sales').forEach(p=>{const id=String(p.targetId),row=saleNetById.get(id)||{client:0,vendor:0};const direction=p.entryType==='reversal'?p.originalDirection:p.direction;const sign=p.entryType==='reversal'?-1:1;if(direction==='in')row.client+=sign*Number(p.amount||0);if(direction==='out')row.vendor+=sign*Number(p.amount||0);saleNetById.set(id,row)});
 const oneTimeClientDue=sales.reduce((t,x)=>{const paid=saleNetById.get(String(x.id))?.client??Number(x.amountReceived||0);return t+Math.max(0,Number(x.saleAmount||0)-paid)},0);
 const oneTimeVendorDue=sales.reduce((t,x)=>{const paid=saleNetById.get(String(x.id))?.vendor||0;return t+Math.max(0,Number(x.costAmount||0)-paid)},0);
 const renewalClientDue=d.renewals.reduce((t,x)=>t+Math.max(0,Number(x.sellingPrice||0)-Number(x.clientPaid||0)),0);
 const renewalVendorDue=d.purchases.reduce((t,x)=>t+Math.max(0,Number(x.amount||0)-Number(x.paidAmount||0)),0);
 const clientDue=renewalClientDue+oneTimeClientDue,vendorDue=renewalVendorDue+oneTimeVendorDue;
 const estimatedMargin=billed-purchaseCost-partnerCost+oneTimeMargin-expenses;
 const byClient=new Map();
 const getClient=(name)=>{const key=name||'Unassigned client';let row=byClient.get(key);if(!row){row={clientName:key,renewals:0,billed:0,cost:0,partnerCost:0,oneTimeSales:0,oneTimeCost:0,received:0,due:0};byClient.set(key,row)}return row};
 d.renewals.forEach(x=>{const r=getClient(x.clientName);r.renewals++;r.billed+=Number(x.sellingPrice||0);r.cost+=Number(x.purchaseCost||0);r.partnerCost+=Number(x.partnerCost||0);r.received+=Number(x.clientPaid||0);r.due+=Math.max(0,Number(x.sellingPrice||0)-Number(x.clientPaid||0))});
 sales.forEach(x=>{const r=getClient(x.clientName);const ledger=saleNetById.get(String(x.id));const paid=ledger?.client??Number(x.amountReceived||0);r.oneTimeSales+=Number(x.saleAmount||0);r.oneTimeCost+=Number(x.costAmount||0);r.received+=paid;r.due+=Math.max(0,Number(x.saleAmount||0)-paid)});
 const clientRows=[...byClient.values()].sort((a,b)=>(b.billed+b.oneTimeSales-b.cost-b.oneTimeCost-b.partnerCost)-(a.billed+a.oneTimeSales-a.cost-a.oneTimeCost-a.partnerCost)).map(x=>({...x,estimatedMargin:x.billed-x.cost-x.partnerCost+x.oneTimeSales-x.oneTimeCost}));
 const profitRegister=[...d.renewals.map(x=>({category:'Renewal',date:x.renewalDate,client:x.clientName,description:x.serviceName,billed:Number(x.sellingPrice||0),cost:Number(x.purchaseCost||0),partner:Number(x.partnerCost||0),profit:Number(x.sellingPrice||0)-Number(x.purchaseCost||0)-Number(x.partnerCost||0),received:Number(x.clientPaid||0),due:Math.max(0,Number(x.sellingPrice||0)-Number(x.clientPaid||0))})),...sales.map(x=>{const ledger=saleNetById.get(String(x.id));const paid=ledger?.client??Number(x.amountReceived||0);return {category:'One-time sale',date:x.saleDate,client:x.clientName,description:x.productName,billed:Number(x.saleAmount||0),cost:Number(x.costAmount||0),partner:null,profit:Number(x.saleAmount||0)-Number(x.costAmount||0),received:paid,due:Math.max(0,Number(x.saleAmount||0)-paid)}})].sort((a,b)=>String(b.date||'').localeCompare(String(a.date||'')));
 const monthMap=new Map();
 d.payments.forEach(x=>{const date=String(x.date||'');if(!/^\d{4}-\d{2}/.test(date))return;const key=date.slice(0,7),r=monthMap.get(key)||{month:key,received:0,paid:0};const effective=x.entryType==='reversal'?x.originalDirection:x.direction,sign=x.entryType==='reversal'?-1:1;if(effective==='in')r.received+=sign*Number(x.amount||0);else if(effective==='out')r.paid+=sign*Number(x.amount||0);monthMap.set(key,r)});
 const monthRows=[...monthMap.values()].sort((a,b)=>b.month.localeCompare(a.month)).slice(0,12).map(x=>({...x,netCash:x.received-x.paid}));
 const rowsTable=(rows,cols)=>miniTable(rows.map(r=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k,typeof v==='number'&&['billed','cost','partnerCost','oneTimeSales','oneTimeCost','received','due','estimatedMargin','month','paid','netCash'].includes(k)?(k==='month'?v:money(v)):v]))),cols);
 return `<div class="page-intro"><div><h3>Reports & analytics</h3><p>Renewal, one-time sale, payment, payable and operating expense figures are loaded from your authenticated Supabase workspace.</p></div><span class="badge">All-time summary</span></div>
 <div class="cards">${metric('Renewal revenue',money(billed),'₹','green','Recurring client billing')}${metric('Renewal vendor cost',money(purchaseCost),'↓','red','Recurring vendor cost')}${metric('Partner share cost',money(partnerCost),'↔','','Recorded against renewals')}${metric('Recorded expenses',money(expenses),'−','amber','All expense records')}${metric('Overall estimated result',money(estimatedMargin),'=',estimatedMargin>=0?'green':'red','Renewal + one-time margins − expenses')}</div>
 <div class="cards">${metric('Client receipts',money(received),'↓','green','Renewals and one-time sales')}${metric('Vendor payments',money(vendorPaid),'↑','','Renewals, purchases and one-time sales')}${metric('Client outstanding',money(clientDue),'₹','amber','Renewals and one-time sales')}${metric('Vendor outstanding',money(vendorDue),'₹','red','Purchase invoices and one-time sales')}</div>
 <section class="panel"><div class="panel-head"><div><h3>Monthly financial statement</h3><p>Monthly recurring billing, one-time margins, expenses and actual cash movement</p></div><label>Month <input type="month" id="statement-month" value="${localDateISO().slice(0,7)}"></label></div><div id="monthly-statement-holder">${monthlyStatementMarkup(localDateISO().slice(0,7),d)}</div></section>
 <section class="panel"><div class="panel-head"><div><h3>Company profit register</h3><p>Renewals and one-time sales use the same profit table. The category column keeps non-recurring products distinct; one-time sales are excluded from forecasts.</p></div></div><div class="table-wrap"><table class="data-table"><thead><tr><th>CATEGORY</th><th>DATE</th><th>CLIENT</th><th>SERVICE / PRODUCT</th><th>BILLED</th><th>VENDOR COST</th><th>PARTNER COST</th><th>COMPANY PROFIT</th><th>RECEIVED</th><th>DUE</th></tr></thead><tbody>${profitRegister.map(x=>`<tr><td><span class="badge">${esc(x.category)}</span></td><td>${esc(x.date||'—')}</td><td>${esc(x.client||'—')}</td><td>${esc(x.description||'—')}</td><td>${money(x.billed)}</td><td>${money(x.cost)}</td><td>${x.partner===null?'—':money(x.partner)}</td><td><strong class="${x.profit>=0?'green-text':'red-text'}">${money(x.profit)}</strong></td><td>${money(x.received)}</td><td>${money(x.due)}</td></tr>`).join('')||'<tr><td colspan="10" class="table-empty">No profit records found.</td></tr>'}</tbody></table></div></section>

 <section class="panel"><div class="panel-head"><div><h3>Client account statement</h3><p>Chronological renewal invoices, receipts, reversals and running balance</p></div><label>Client <select class="field" id="client-statement-select"><option value="">Select client</option>${[...new Set([...d.renewals.map(x=>x.clientName||'Unassigned client'),...sales.map(x=>x.clientName||'Unassigned client')])].sort((a,b)=>a.localeCompare(b)).map(n=>`<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select></label></div><div id="client-statement-holder">${clientAccountStatementMarkup('',d)}</div></section>
 <section class="panel"><div class="panel-head"><div><h3>Vendor account statement</h3><p>Chronological purchase invoices, vendor payments, reversals and running payable</p></div><label>Vendor <select class="field" id="vendor-statement-select"><option value="">Select vendor</option>${[...new Set([...d.purchases.map(x=>x.vendorName||'Unassigned vendor'),...sales.map(x=>x.vendorName||'Unassigned vendor')])].sort((a,b)=>a.localeCompare(b)).map(n=>`<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select></label></div><div id="vendor-statement-holder">${vendorAccountStatementMarkup('',d)}</div></section>
 <section class="panel"><div class="panel-head"><div><h3>Monthly cash movement</h3><p>Based on dated payment ledger entries, including one-time client receipts and vendor payments.</p></div></div>${rowsTable(monthRows,['month','received','paid','netCash'])}</section>
 <section class="panel"><div class="panel-head"><div><h3>Payment reconciliation</h3><p>Compares renewal and purchase balances with their net payment-ledger entries. One-time sale balances are summarised above.</p></div><span class="badge">${mismatchCount===0?'All matched':'Review '+mismatchCount}</span></div>${reconciliation.length?`<div class="table-wrap"><table class="data-table"><thead><tr><th>RECORD</th><th>PARTY</th><th>REFERENCE</th><th>RECORD PAID</th><th>LEDGER NET</th><th>DIFFERENCE</th><th>ENTRIES</th><th>STATUS</th></tr></thead><tbody>${reconciliation.map(x=>`<tr><td>${esc(x.recordType)} #${x.recordId}</td><td>${esc(x.party)}</td><td>${esc(x.reference)}</td><td>${money(x.recordedPaid)}</td><td>${money(x.ledgerNet)}</td><td>${money(x.difference)}</td><td>${x.entries}</td><td>${esc(x.status)}</td></tr>`).join('')}</tbody></table></div>`:'<div class="table-empty">No renewal or purchase records to reconcile.</div>'}</section>
 <section class="panel"><div class="panel-head"><div><h3>Vendor purchase summary</h3><p>Purchase invoices and actual payment records are shown separately</p></div></div>${rowsTable([{label:'Purchase invoices',value:money(purchaseInvoices)},{label:'Payments made',value:money(vendorPaid)},{label:'Outstanding balance',value:money(vendorDue)}],['label','value'])}</section>
 <div class="info-card"><h4>Important reporting notes</h4><p>Overall estimated result = recurring renewal revenue − renewal vendor cost − partner share + one-time sale margin − operating expenses. One-time sale margin is recognised once in the sale month and never enters recurring renewal forecasts. Actual client receipts and vendor payments are shown by payment date, net of reversals. This is a management estimate, not an audited or tax profit figure.</p></div>`;
}
function dataPage(){return `<div class="page-intro"><div><h3>Data & backup</h3><p>Manage browser-local records and export a workspace-scoped copy of cloud business data.</p></div></div><div class="section-grid"><div class="info-card"><h4>Cloud workspace backup</h4><p>Export cloud records from your signed-in Supabase workspace. Available to workspace owners and admins. The export includes clients, services, vendors, renewals, purchases, partners, partner costs, expenses and payment ledgers.</p><br><button class="primary" id="export-cloud-backup">Download cloud workspace backup</button><p class="tiny muted" id="cloud-backup-status" role="status"></p></div><div class="info-card"><h4>Cloud restore</h4><p><b>Not enabled yet.</b> A safe restore must preserve UUID relationships and immutable payment/reversal ledgers in one transaction. Do not manually import this JSON or overwrite live tables.</p></div><div class="info-card"><h4>Legacy browser data export</h4><p>Download records currently stored in this browser's IndexedDB. These records are separate from cloud workspace data.</p><br><button class="secondary" id="export-all">Download browser JSON backup</button></div><div class="info-card"><h4>Restore legacy browser data</h4><p><b>Warning:</b> restoring replaces IndexedDB records in this browser only. It does not restore Supabase cloud records.</p><br><input type="file" id="restore-file" accept=".json,application/json" class="field"></div><div class="info-card"><h4>Backup handling</h4><p>Cloud backup files contain confidential business and financial information. Store them in an access-controlled location. Never commit backup files, customer data or Supabase secrets to GitHub.</p></div></div>`}
function settingsPage(){return `<div class="page-intro"><div><h3>Application settings</h3><p>Owner workspace preferences and access protection.</p></div></div><div class="section-grid"><div class="info-card"><h4>Cloud authentication</h4><p>Signed in through Supabase Authentication. Workspace membership and role are checked before cloud-backed business modules are opened.</p></div><div class="info-card"><h4>Workspace details</h4><p><b>SK Infoworks CRM</b><br>Supabase authentication and workspace-scoped cloud records<br>Legacy IndexedDB records are not automatically synchronised.</p></div><div class="info-card"><h4>Application version</h4><p>Foundation build · 2.0.0<br>Database schema version 1</p></div></div>`}
function wirePage(){const clientStatementSelect=$('#client-statement-select');if(clientStatementSelect)clientStatementSelect.onchange=async()=>{const [clients,services,renewals,vendors,purchases,payments,partners,expenses]=await Promise.all(STORES.map(all));$('#client-statement-holder').innerHTML=clientAccountStatementMarkup(clientStatementSelect.value,{clients,services,renewals,vendors,purchases,payments,partners,expenses});};const vendorStatementSelect=$('#vendor-statement-select');if(vendorStatementSelect)vendorStatementSelect.onchange=async()=>{const [clients,services,renewals,vendors,purchases,payments,partners,expenses]=await Promise.all(STORES.map(all));$('#vendor-statement-holder').innerHTML=vendorAccountStatementMarkup(vendorStatementSelect.value,{clients,services,renewals,vendors,purchases,payments,partners,expenses});};const statementMonth=$('#statement-month');if(statementMonth)statementMonth.onchange=async()=>{if(!/^\d{4}-\d{2}$/.test(statementMonth.value))return;const [clients,services,renewals,vendors,purchases,payments,partners,expenses]=await Promise.all(STORES.map(all));$('#monthly-statement-holder').innerHTML=monthlyStatementMarkup(statementMonth.value,{clients,services,renewals,vendors,purchases,payments,partners,expenses});};document.querySelectorAll('[data-reverse-payment]').forEach(b=>b.onclick=()=>reversePayment(Number(b.dataset.reversePayment)));document.querySelectorAll('[data-edit-store]').forEach(b=>b.onclick=()=>openEdit(b.dataset.editStore,Number(b.dataset.recordId)));document.querySelectorAll('[data-delete-store]').forEach(b=>b.onclick=()=>safeDelete(b.dataset.deleteStore,Number(b.dataset.recordId)));document.querySelectorAll('[data-go]').forEach(b=>b.onclick=()=>go(b.dataset.go));document.querySelectorAll('[data-add]').forEach(b=>b.onclick=()=>openAdd(b.dataset.add));const search=$('#table-search');if(search)search.oninput=async()=>{const s=currentPage,store=s;const rows=await all(store);const q=search.value.toLowerCase();const cols={clients:['name','company','phone','email','status'],vendors:['name','contact','email','phone'],renewals:['clientName','serviceName','renewalDate','sellingPrice','purchaseCost','partnerName','partnerCost','clientPaymentStatus'],partners:['name','shareType','shareValue','status'],expenses:['date','category','description','amount','status']}[store]||[];$('#table-holder').innerHTML=miniTable(rows.filter(r=>cols.some(c=>String(r[c]||'').toLowerCase().includes(q))),cols,store)};if($('#export-all'))$('#export-all').onclick=exportBackup;const cloudBackup=$('#export-cloud-backup');if(cloudBackup)cloudBackup.onclick=async()=>{const status=$('#cloud-backup-status');cloudBackup.disabled=true;cloudBackup.textContent='Preparing cloud backup…';if(status)status.textContent='Reading workspace records securely…';try{const result=await window.SKCloudBackup.exportWorkspace();if(status)status.textContent=`Backup downloaded for ${result.workspace}. Records: ${Object.entries(result.counts).map(([k,v])=>`${k} ${v}`).join(' · ')}${result.digest?' · SHA-256 checksum generated.':''}`;}catch(error){if(status)status.textContent=error.message||'Cloud backup failed. No file was downloaded.';}finally{cloudBackup.disabled=false;cloudBackup.textContent='Download cloud workspace backup';}};const restore=$('#restore-file');if(restore)restore.onchange=()=>restoreBackup(restore.files?.[0])}
async function openEdit(store,id){
 const rows=await all(store),record=rows.find(r=>Number(r.id)===id);if(!record){alert('Record not found. Refresh and try again.');return;}
 const fields={
  clients:[['name','Client name'],['company','Company'],['phone','Phone'],['email','Email'],['status','Status','select','Active,Inactive,Prospect']],
  vendors:[['name','Vendor name'],['contact','Contact person'],['email','Email'],['phone','Phone']],
  renewals:[['clientName','Client name'],['serviceName','Service name'],['renewalDate','Renewal date','date'],['partnerName','Partner name (optional)'],['partnerCost','Partner share cost for this renewal (optional)','number'],['vendorName','Vendor name'],['purchaseInvoice','Vendor purchase invoice no.']],
  purchases:[['vendorName','Vendor name'],['invoiceNo','Purchase invoice number'],['date','Invoice date','date'],['dueDate','Due date','date']],
  partners:[['name','Partner name'],['shareType','Share type','select','Percentage,Fixed'],['shareValue','Share value','number'],['status','Status','select','Active,Inactive']],
  expenses:[['date','Expense date','date'],['category','Category'],['description','Description'],['amount','Amount','number'],['status','Payment status','select','Paid,Outstanding']]
 };
 const editable=fields[store];if(!editable)return;const modal=document.createElement('div');modal.className='modal-backdrop';
 const html=editable.map(([key,label,type='text',opts=''])=>{let val=record[key]??'';if(type==='select')return `<div class="form-field"><label>${label}</label><select class="field" name="${key}">${opts.split(',').map(o=>`<option ${String(val)===o?'selected':''}>${o}</option>`).join('')}</select></div>`;return `<div class="form-field"><label>${label}</label><input class="field" name="${key}" type="${type}" value="${esc(val)}" ${type==='number'?'min="0" step="0.01"':''}></div>`}).join('');
 const financial=store==='renewals'||store==='purchases';modal.innerHTML=`<div class="modal"><h3>Edit ${store.slice(0,-1)}</h3><p>${financial?'Financial totals and payment balances are locked here to protect the payment ledger.':'Update the record details below.'}</p><form id="edit-form"><div class="form-grid">${html}</div><div class="modal-actions"><button type="button" class="secondary" id="cancel-modal">Cancel</button><button class="primary">Save changes</button></div></form></div>`;$('#modal-root').append(modal);$('#cancel-modal').onclick=()=>modal.remove();
 $('#edit-form').onsubmit=async e=>{e.preventDefault();const changes=Object.fromEntries(new FormData(e.target));if(store==='renewals'){const cents=toCents(changes.partnerCost||0);if(!Number.isSafeInteger(cents)||cents<0){alert('Enter a valid non-negative partner share cost.');return;}changes.partnerCost=cents/100;changes.partnerName=String(changes.partnerName||'').trim();}if(store==='expenses'){const cents=toCents(changes.amount);if(!Number.isSafeInteger(cents)||cents<=0){alert('Enter a valid expense amount greater than zero.');return;}changes.amount=cents/100;}try{await put(store,{...record,...changes, id:record.id,updatedAt:new Date().toISOString()});modal.remove();await render();}catch(err){alert(err.message||'Unable to update this record.');}};
}
async function safeDelete(store,id){
 const rows=await all(store),record=rows.find(r=>Number(r.id)===id);if(!record)return alert('Record not found. Refresh and try again.');
 if(!['clients','vendors','partners','expenses'].includes(store))return alert('Renewals and vendor purchases cannot be deleted here because they are financial records.');
 const [renewals,purchases]=await Promise.all([all('renewals'),all('purchases')]);let used=false,reason='';
 if(store==='clients'){used=renewals.some(r=>String(r.clientName||'').trim().toLowerCase()===String(record.name||'').trim().toLowerCase());reason='This client is referenced by one or more renewals.';}
 if(store==='vendors'){used=renewals.some(r=>String(r.vendorName||'').trim().toLowerCase()===String(record.name||'').trim().toLowerCase())||purchases.some(r=>String(r.vendorName||'').trim().toLowerCase()===String(record.name||'').trim().toLowerCase());reason='This vendor is referenced by a renewal or purchase invoice.';}
 if(store==='partners'){used=renewals.some(r=>String(r.partnerName||'').trim().toLowerCase()===String(record.name||'').trim().toLowerCase());reason='This partner is referenced by one or more renewals.';}
 if(used)return alert(`Cannot delete. ${reason} Update the linked records first.`);
 if(!confirm(`Delete ${record.name||record.description||'this record'}? This cannot be undone. Export a backup first if you may need it.`))return;
 try{await remove(store,id);await render();}catch(err){alert(err.message||'Delete failed.');}
}
async function reversePayment(id){
 const rows=await all('payments'),payment=rows.find(x=>Number(x.id)===id);
 if(!payment||payment.entryType==='reversal')return alert('Payment entry not found or cannot be reversed.');
 if(rows.some(x=>x.entryType==='reversal'&&Number(x.reversalOf)===id))return alert('This payment has already been reversed.');
 const reason=prompt(`Reverse ${money(payment.amount)} for ${payment.party||'this party'}? Enter a reason for the audit trail:`);
 if(reason===null)return;if(!reason.trim())return alert('Please enter a reason. No changes were made.');
 if(!confirm('This will add a separate reversal entry and reduce the linked paid balance. The original payment will remain in history. Continue?'))return;
 try{await reversePaymentAtomic(id,reason);await render();}catch(error){alert(error.message||'Payment reversal failed.');}
}
function openAdd(store){
 const fields={
  clients:[['name','Client name'],['company','Company'],['phone','Phone'],['email','Email'],['status','Status','select','Active,Inactive,Prospect']],
  vendors:[['name','Vendor name'],['contact','Contact person'],['email','Email'],['phone','Phone']],
  purchases:[['vendorName','Vendor name'],['invoiceNo','Purchase invoice number'],['date','Invoice date','date'],['dueDate','Due date','date'],['amount','Purchase amount','number'],['paidAmount','Amount already paid','number'],['vendorPaymentDate','Initial payment date','date']],
  renewals:[['clientName','Client name'],['serviceName','Service name'],['renewalDate','Renewal date','date'],['sellingPrice','Client billing amount','number'],['purchaseCost','Vendor purchase cost','number'],['partnerName','Partner name (optional)'],['partnerCost','Partner share cost for this renewal (optional)','number'],['clientPaid','Client amount received','number'],['clientPaymentDate','Initial receipt date','date'],['vendorName','Vendor name'],['purchaseInvoice','Vendor purchase invoice no.']],
  partners:[['name','Partner name'],['shareType','Share type','select','Percentage,Fixed'],['shareValue','Share value','number'],['status','Status','select','Active,Inactive']],
  expenses:[['date','Expense date','date'],['category','Category'],['description','Description'],['amount','Amount','number'],['status','Payment status','select','Paid,Outstanding']]
 };
 if(store==='payments'){openCloudPayment();return;}
 const list=fields[store];if(!list)return;
 const fieldHTML=list.map(([k,label,type='text',opts=''])=>{
  let control;
  if(type==='select') control=`<select class="field" name="${k}">${opts.split(',').map(o=>`<option>${o}</option>`).join('')}</select>`;
  else {const dateValue=type==='date'?`value="${localDateISO()}"`:'';const numberAttrs=type==='number'?'min="0" step="0.01"':'';const required=['name','sellingPrice','amount'].includes(k)?'required':'';const minimum=['sellingPrice','amount'].includes(k)?'min="0.01"':'';control=`<input class="field" name="${k}" type="${type}" ${numberAttrs} ${minimum} ${dateValue} ${required}>`;}
  return `<div class="form-field"><label>${label}</label>${control}</div>`;
 }).join('');
 const modal=document.createElement('div');modal.className='modal-backdrop';
 modal.innerHTML=`<div class="modal"><h3>Add ${store.slice(0,-1)}</h3><p>Any opening amount received or paid will also be added to payment history.</p><form id="add-form"><div class="form-grid">${fieldHTML}</div><div class="modal-actions"><button type="button" class="secondary" id="cancel-modal">Cancel</button><button class="primary">Save record</button></div></form></div>`;
 $('#modal-root').append(modal);$('#cancel-modal').onclick=()=>modal.remove();
 $('#add-form').onsubmit=async e=>{
  e.preventDefault();const data=Object.fromEntries(new FormData(e.target));
  try{
   if(store==='renewals'||store==='purchases'){
    if(store==='renewals'){data.sellingPrice=Number(data.sellingPrice||0);data.purchaseCost=Number(data.purchaseCost||0);data.partnerCost=Number(data.partnerCost||0);data.clientPaid=Number(data.clientPaid||0);}
    else {data.amount=Number(data.amount||0);data.paidAmount=Number(data.paidAmount||0);}
    await createFinancialRecordWithOpeningPayment(store,data);
   } else {if(store==='expenses')data.amount=Number(data.amount||0);data.createdAt=new Date().toISOString();await put(store,data);}
   modal.remove();await render();
  }catch(error){alert(error.message||'Unable to save this record. No changes were committed.');}
 };
}
async function openPayment(){
const [renewals,purchases]=await Promise.all([all('renewals'),all('purchases')]);
const modal=document.createElement('div');modal.className='modal-backdrop';
modal.innerHTML=`<div class="modal"><h3>Record payment</h3><p>Link this payment to a renewal or vendor purchase.</p><form id="payment-form"><div class="form-grid">
<div class="form-field"><label>Direction</label><select class="field" name="direction" id="payment-direction"><option value="in">Received from client</option><option value="out">Paid to vendor</option></select></div>
<div class="form-field"><label>Related record</label><select class="field" name="targetId" id="payment-target" required></select></div>
<div class="form-field"><label>Amount</label><input class="field" name="amount" type="number" min="0.01" step=".01" required></div>
<div class="form-field"><label>Payment date</label><input class="field" name="date" type="date" required value="${localDateISO()}"></div>
<div class="form-field"><label>Reference</label><input class="field" name="reference"></div><div class="form-field"><label>Notes</label><input class="field" name="notes"></div>
</div><div class="modal-actions"><button type="button" class="secondary" id="cancel-modal">Cancel</button><button class="primary">Save payment</button></div></form></div>`;
$('#modal-root').append(modal);$('#cancel-modal').onclick=()=>modal.remove();
const direction=$('#payment-direction'),target=$('#payment-target');
function fill(){const incoming=direction.value==='in',rows=incoming?renewals:purchases;target.innerHTML=rows.map(r=>{const due=Math.max(0,(Number(incoming?r.sellingPrice:r.amount)||0)-Number(incoming?(r.clientPaid||0):(r.paidAmount||0)));const label=incoming?`${r.clientName||'Client'} — ${r.serviceName||'Service'}`:`${r.vendorName||'Vendor'} — ${r.invoiceNo||'Purchase'}`;return `<option value="${r.id}">${esc(label)} · Due ${money(due)}</option>`}).join('')||'<option value="">No related records available</option>'}
direction.onchange=fill;fill();
$('#payment-form').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target)),incoming=d.direction==='in',store=incoming?'renewals':'purchases',id=Number(d.targetId),rows=incoming?renewals:purchases,row=rows.find(x=>Number(x.id)===id);if(!row){alert('Create the renewal or vendor purchase first.');return}
const amount=Number(d.amount),total=Number(incoming?row.sellingPrice:row.amount)||0,paid=Number(incoming?row.clientPaid:row.paidAmount)||0,balance=Math.max(0,total-paid);
if(!Number.isFinite(amount)||amount<=0){alert('Enter a valid payment amount.');return}if(amount>balance+0.0001){alert(`Payment exceeds outstanding balance ${money(balance)}.`);return}
d.party=incoming?(row.clientName||'Client'):(row.vendorName||'Vendor');
try{await recordPaymentAtomic(store,id,d);modal.remove();await render()}catch(error){alert(error.message||'Unable to save payment. No changes were committed.')}
};
}
async function exportBackup(){
  const tx=db.transaction(STORES,'readonly'),data={};
  await Promise.all(STORES.map(store=>new Promise((resolve,reject)=>{const req=tx.objectStore(store).getAll();req.onsuccess=()=>{data[store]=req.result;resolve()};req.onerror=()=>reject(req.error)})));
  await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('Backup export was interrupted.'))});
  const blob=new Blob([JSON.stringify({app:'SK Infoworks CRM',version:2,format:'skcrm-json-backup',exportedAt:new Date().toISOString(),stores:STORES,data},null,2)],{type:'application/json'});
  download(blob,'sk-infoworks-crm-backup.json');
}
function validateBackup(payload){
  if(!payload||payload.app!=='SK Infoworks CRM'||payload.version!==2||payload.format!=='skcrm-json-backup'||!payload.data)throw new Error('This is not a supported SK Infoworks CRM JSON backup.');
  for(const store of STORES){const rows=payload.data[store];if(!Array.isArray(rows))throw new Error(`Backup is missing the ${store} table.`);const ids=new Set();for(const row of rows){if(!row||!Number.isSafeInteger(Number(row.id))||Number(row.id)<=0)throw new Error(`Invalid record ID found in ${store}.`);const id=Number(row.id);if(ids.has(id))throw new Error(`Duplicate record ID ${id} found in ${store}.`);ids.add(id)}}
  const renewalIds=new Set(payload.data.renewals.map(x=>Number(x.id))),purchaseIds=new Set(payload.data.purchases.map(x=>Number(x.id)));
  for(const payment of payload.data.payments){const amount=toCents(payment.amount);if(!['in','out'].includes(payment.direction)||!Number.isSafeInteger(amount)||amount<=0)throw new Error('Backup contains an invalid payment entry.');if(payment.entryType==='reversal'){if(!Number.isSafeInteger(Number(payment.reversalOf))||!['renewals','purchases'].includes(payment.targetStore))throw new Error('Backup contains an invalid reversal entry.');}else if((payment.direction==='in'&&payment.targetStore!=='renewals')||(payment.direction==='out'&&payment.targetStore!=='purchases'))throw new Error('Backup contains a payment linked to the wrong record type.');const valid=payment.targetStore==='renewals'?renewalIds.has(Number(payment.targetId)):payment.targetStore==='purchases'?purchaseIds.has(Number(payment.targetId)):false;if(!valid)throw new Error('A payment refers to a missing renewal or vendor purchase. Restore cancelled.')}
  for(const reversal of payload.data.payments.filter(x=>x.entryType==='reversal')){const original=payload.data.payments.find(x=>Number(x.id)===Number(reversal.reversalOf));if(!original||original.entryType==='reversal'||original.targetStore!==reversal.targetStore||Number(original.targetId)!==Number(reversal.targetId)||Number(original.amount)!==Number(reversal.amount)||reversal.direction===original.direction||reversal.originalDirection!==original.direction)throw new Error('Backup contains a reversal that does not match its original payment.');if(payload.data.payments.filter(x=>x.entryType==='reversal'&&Number(x.reversalOf)===Number(original.id)).length!==1)throw new Error('Backup contains duplicate reversals for one payment.')}
  return true;
}
async function restoreBackup(file){
  if(!file)return;
  try{
    const payload=JSON.parse(await file.text());validateBackup(payload);
    const counts=STORES.map(s=>`${s}: ${payload.data[s].length}`).join('\n');
    if(!confirm(`This backup passed basic validation. Restoring will REPLACE all current CRM records in this browser.\n\nBackup records:\n${counts}\n\nFirst download a fresh backup of the current data. Continue only if you understand this replacement.`))return;
    const tx=db.transaction(STORES,'readwrite');
    for(const store of STORES){const objectStore=tx.objectStore(store);objectStore.clear();for(const row of payload.data[store])objectStore.add(row)}
    await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error||new Error('Restore failed.'));tx.onabort=()=>reject(tx.error||new Error('Restore was cancelled; existing records were not replaced.'))});
    alert('Restore completed. The CRM will reload its records.');await render();
  }catch(error){alert(error.message||'Backup could not be restored. Existing records were not intentionally changed.')}finally{const input=$('#restore-file');if(input)input.value=''}
}
function download(blob,name){const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}

// Supabase Auth is initialized above; no legacy local-PIN lock setup is used.
