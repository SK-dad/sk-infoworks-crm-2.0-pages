/* Workspace-scoped partner master records. */
(function () {
  'use strict';
  function context() {
    if (!window.SKAuth || !window.SKAuth.membership) throw new Error('Your workspace session is not ready. Sign in again.');
    return { db: window.SKAuth.getClient(), workspaceId: window.SKAuth.membership.workspaceId };
  }
  function clean(input) {
    const name=String(input.name||'').trim(); if(!name) throw new Error('Partner name is required.');
    const share_type=String(input.share_type||'Fixed'); if(!['Fixed','Percentage'].includes(share_type)) throw new Error('Select a valid share type.');
    const share_value=Number(input.share_value||0); if(!Number.isFinite(share_value)||share_value<0||Math.round(share_value*100)!==share_value*100) throw new Error('Enter a valid share value.');
    const status=String(input.status||'Active'); if(!['Active','Inactive'].includes(status)) throw new Error('Select a valid status.');
    return {name,share_type,share_value,status};
  }
  async function list(){const {db,workspaceId}=context();const {data,error}=await db.from('partners').select('id,name,share_type,share_value,status,created_at').eq('workspace_id',workspaceId).order('name');if(error)throw new Error('Could not load cloud partners: '+error.message);return data||[];}
  async function save(id,input){const {db,workspaceId}=context();const row=clean(input);const q=id?db.from('partners').update(row).eq('workspace_id',workspaceId).eq('id',id):db.from('partners').insert({...row,workspace_id:workspaceId});const {data,error}=await q.select('id').single();if(error)throw new Error('Partner could not be '+(id?'updated':'saved')+': '+error.message);return data;}
  async function remove(id){const {db,workspaceId}=context();const {error}=await db.from('partners').delete().eq('workspace_id',workspaceId).eq('id',id);if(error)throw new Error('Partner could not be deleted. It may be linked to a renewal. '+error.message);}
  window.SKPartners=Object.freeze({list,create:input=>save(null,input),update:(id,input)=>save(id,input),remove});
})();
