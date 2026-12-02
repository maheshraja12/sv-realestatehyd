/**
 * Persistent PostgreSQL CRM API for production Vercel deployments.
 * No production route silently reads or writes instance-local SQLite.
 */
const express = require('express');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { getPgPool } = require('../../database/postgres');
const { requireAuth, requireSuperAdmin } = require('../../middleware/auth');
router.use(requireAuth);

const STAGES = [
 ['new','New Lead','#3b82f6','fa-user-plus'],['not_contacted','Not Contacted','#64748b','fa-phone-slash'],
 ['contacted','Contacted','#0ea5e9','fa-phone'],['qualified','Qualified','#8b5cf6','fa-clipboard-check'],
 ['interested','Interested','#ec4899','fa-heart'],['site_visit_scheduled','Site Visit Scheduled','#f59e0b','fa-calendar-alt'],
 ['site_visit_completed','Site Visit Completed','#10b981','fa-check-circle'],['negotiation','Negotiation','#f97316','fa-handshake'],
 ['booking_in_progress','Booking in Progress','#d97706','fa-file-signature'],['converted','Converted','#059669','fa-trophy'],
 ['lost','Lost','#ef4444','fa-times-circle'],['spam','Invalid / Spam','#6b7280','fa-ban']
];
const STAGE_SET = new Set(STAGES.map(s=>s[0]));
const ROLE_SET = new Set(['admin','agent']);
const poolFor = res => { const p=getPgPool(); if(!p)res.status(503).json({error:'Persistent CRM database unavailable; no local fallback was used.'}); return p; };
const idOf = v => { const n=Number(v); return Number.isSafeInteger(n)&&n>0?n:null; };
const isAgent = req => String(req.session.userRole||'').toLowerCase()==='agent';
const normalize = v => { const k=String(v||'').toLowerCase().trim().replace(/[\s/-]+/g,'_'); const a={new_lead:'new',visit_scheduled:'site_visit_scheduled',visit_completed:'site_visit_completed',won:'converted',closed:'converted',booking:'booking_in_progress',invalid:'spam'}; return a[k]||k; };
const money = v => { const s=String(v||'').toLowerCase().replace(/,/g,''); let m=s.match(/([\d.]+)\s*(?:cr|crore)/); if(m)return Math.round(+m[1]*1e7); m=s.match(/([\d.]+)\s*(?:l|lakh|lac)/); if(m)return Math.round(+m[1]*1e5); m=s.match(/\d+/); return m?+m[0]:0; };
const canSeeLead = (lead,req) => !isAgent(req)||Number(lead.assigned_to)===Number(req.session.userId)||Number(lead.assigned_agent_id)===Number(req.session.userId);
async function gate(req,res,next,feature,agentsAllowed){
 const role=String(req.session.userRole||'').toLowerCase();
 if(role==='superadmin')return next();
 if(role==='agent')return agentsAllowed?next():res.status(403).json({error:'This module is restricted to administrators.'});
 if(role!=='admin')return res.status(403).json({error:'Access denied.'});
 const p=poolFor(res);if(!p)return;
 try{const r=await p.query('SELECT value FROM settings WHERE key=$1',['admin_perm_'+feature]);if(feature==='leads'||['1','true'].includes(r.rows[0]?.value))return next();return res.status(403).json({error:feature+' access is disabled by Super Admin.'});}
 catch(e){console.error('[CRM PERMISSION]',e.message);res.status(503).json({error:'Could not verify CRM permissions.'});}
}
async function tx(pool,fn){const c=await pool.connect();try{await c.query('BEGIN');const v=await fn(c);await c.query('COMMIT');return v;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
async function addActivity(db,req,d){await db.query('INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[d.lead_id||null,d.customer_id||null,req.session.userId,req.session.userName||'Staff',d.type||'note',d.title||'CRM update',d.notes||null,JSON.stringify(d.metadata||{})]);}
async function addAudit(db,req,action,entity,id,details){await db.query('INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,$3,$4,$5,$6,$7)',[req.session.userId,req.session.userName||'Staff',action,entity,String(id||''),details||null,req.ip||null]);}
async function getLead(db,id){const r=await db.query('SELECT * FROM leads WHERE id=$1',[id]);return r.rows[0]||null;}
function csvRow(line){const a=[];let v='',q=false;for(let i=0;i<line.length;i++){const ch=line[i];if(ch==='"'){if(q&&line[i+1]==='"'){v+='"';i++;}else q=!q;}else if(ch===','&&!q){a.push(v.trim());v='';}else v+=ch;}a.push(v.trim());return a;}

// Pipeline board
router.get('/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const args=[];let where='TRUE';
  if(isAgent(req)){args.push(req.session.userId);where+=' AND (l.assigned_to=$'+args.length+' OR l.assigned_agent_id=$'+args.length+')';}
  if(req.query.agent_id&&!isAgent(req)){args.push(idOf(req.query.agent_id));where+=' AND COALESCE(l.assigned_to,l.assigned_agent_id)=$'+args.length;}
  if(req.query.category){args.push(String(req.query.category));where+=' AND (l.property_category=$'+args.length+' OR l.property_requirement=$'+args.length+')';}
  if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (l.customer_name ILIKE $'+args.length+' OR l.phone ILIKE $'+args.length+' OR l.lead_code ILIKE $'+args.length+')';}
  const r=await p.query("SELECT l.id,l.lead_code,l.customer_name,l.phone,l.email,l.property_category,l.budget,l.preferred_location,l.status,l.priority,l.assigned_agent_id,l.assigned_to,l.created_at,l.next_follow_up,l.next_follow_up_date,p.title AS property_title,u.name AS agent_name,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.lead_id=l.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.lead_id=l.id) AS site_visits_count FROM leads l LEFT JOIN properties p ON p.id=l.property_id LEFT JOIN users u ON u.id=COALESCE(l.assigned_to,l.assigned_agent_id) WHERE "+where+" ORDER BY l.id DESC LIMIT 500",args);
  const groups={};STAGES.forEach((s,i)=>groups[s[0]]={id:s[0],name:s[1],order:i+1,color:s[2],icon:s[3],leads:[],count:0,totalValue:0});
  let value=0,won=0;r.rows.forEach(l=>{const key=STAGE_SET.has(l.status)?l.status:'new',v=money(l.budget),g=groups[key];l.estimatedValue=v;g.leads.push(l);g.count++;g.totalValue+=v;value+=v;if(key==='converted')won++;});
  res.json({stages:STAGES.map(s=>groups[s[0]]),summary:{totalLeads:r.rows.length,totalValue:value,convertedCount:won,conversionRate:r.rows.length?Number((won/r.rows.length*100).toFixed(1)):0}});
 }catch(e){console.error('[CRM PIPELINE]',e.message);res.status(500).json({error:'Failed to load persistent pipeline data.'});}
});
router.patch('/pipeline/move',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.body.lead_id),stage=normalize(req.body.target_stage);if(!id||!STAGE_SET.has(stage))return res.status(400).json({error:'Valid lead_id and target_stage are required.'});
 try{const result=await tx(p,async db=>{const l=await getLead(db,id);if(!l)return null;if(!canSeeLead(l,req))return {forbidden:true};await db.query('UPDATE leads SET status=$1,updated_at=NOW() WHERE id=$2',[stage,id]);await addActivity(db,req,{lead_id:id,customer_id:l.customer_id,type:'status_change',title:'Stage moved to '+STAGES.find(s=>s[0]===stage)[1],notes:req.body.reason||('Pipeline transition from '+l.status+' to '+stage),metadata:{old_status:l.status,new_status:stage}});await addAudit(db,req,'pipeline_stage_change','lead',id,l.status+' → '+stage);return {old_status:l.status};});if(!result)return res.status(404).json({error:'Lead not found'});if(result.forbidden)return res.status(403).json({error:'You can only manage leads assigned to you.'});res.json({success:true,lead_id:id,old_status:result.old_status,new_status:stage});}
 catch(e){console.error('[CRM PIPELINE MOVE]',e.message);res.status(500).json({error:'Could not update pipeline stage.'});}
});

// Follow-up tasks
router.get('/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{const args=[];let where='TRUE';const tab=String(req.query.tab||'all');if(isAgent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$'+args.length+' OR l.assigned_to=$'+args.length+' OR l.assigned_agent_id=$'+args.length+')';}
 if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";else if(tab==='pending')where+=" AND t.status='pending'";
 const r=await p.query('SELECT t.*,l.customer_name,l.phone AS lead_phone,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const c=await p.query("SELECT COUNT(*) FILTER(WHERE t.status='pending')::int AS pending,COUNT(*) FILTER(WHERE t.status='completed')::int AS completed,COUNT(*) FILTER(WHERE t.status='pending' AND t.scheduled_at::date=CURRENT_DATE)::int AS today,COUNT(*) FILTER(WHERE t.status='pending' AND t.scheduled_at<NOW())::int AS overdue,COUNT(*)::int AS all FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id"+(isAgent(req)?' WHERE (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)':''),isAgent(req)?[req.session.userId]:[]);
 res.json({tasks:r.rows,counts:c.rows[0]||{pending:0,completed:0,today:0,overdue:0,all:0}});
 }catch(e){console.error('[CRM FOLLOWUPS]',e.message);res.status(500).json({error:'Failed to load follow-ups.'});}
});
router.post('/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const title=String(req.body.title||'').trim(),date=req.body.scheduled_at,leadId=req.body.lead_id?idOf(req.body.lead_id):null;if(!title||!date||!Number.isFinite(Date.parse(date)))return res.status(400).json({error:'A title and valid scheduled_at date are required.'});
 try{const task=await tx(p,async db=>{if(leadId){const l=await getLead(db,leadId);if(!l)return {missing:true};if(!canSeeLead(l,req))return {forbidden:true};}const customerId=req.body.customer_id?idOf(req.body.customer_id):null;if(isAgent(req)&&customerId){const own=await db.query('SELECT id FROM customer_profiles WHERE id=$1 AND assigned_to=$2',[customerId,req.session.userId]);if(!own.rows.length)return {forbidden:true};}const code='SV-TASK-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(2).toString('hex').toUpperCase();const r=await db.query("INSERT INTO follow_up_tasks(task_code,lead_id,customer_id,assigned_to,title,description,scheduled_at,priority,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING *",[code,leadId,customerId,isAgent(req)?req.session.userId:(idOf(req.body.assigned_to)||req.session.userId),title,req.body.description||null,date,req.body.priority||'medium',req.session.userId]);await addActivity(db,req,{lead_id:leadId,type:'follow_up_created',title:'Follow-up scheduled: '+title,notes:req.body.description||null});await addAudit(db,req,'create','follow_up_task',r.rows[0].id,'Created '+code);return r.rows[0];});if(task.missing)return res.status(404).json({error:'Lead not found'});if(task.forbidden)return res.status(403).json({error:'Cannot create a follow-up for an unassigned lead.'});res.status(201).json({success:true,task_id:task.id,task_code:task.task_code,task});}
 catch(e){console.error('[CRM FOLLOWUP CREATE]',e.message);res.status(500).json({error:'Could not create follow-up.'});}
});
router.patch('/followups/:id',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.params.id);if(!id)return res.status(400).json({error:'Invalid task id.'});const patch={};['status','result_notes','scheduled_at','priority','title','description'].forEach(k=>{if(req.body[k]!==undefined)patch[k]=req.body[k];});if(req.body.reschedule_at)patch.scheduled_at=req.body.reschedule_at;if(patch.status&&!['pending','completed','cancelled'].includes(patch.status))return res.status(400).json({error:'Invalid follow-up status.'});
 try{const result=await tx(p,async db=>{const r=await db.query('SELECT * FROM follow_up_tasks WHERE id=$1 FOR UPDATE',[id]),t=r.rows[0];if(!t)return null;if(isAgent(req)&&Number(t.assigned_to)!==Number(req.session.userId)){const leadAccess=t.lead_id?await db.query('SELECT id FROM leads WHERE id=$1 AND (assigned_to=$2 OR assigned_agent_id=$2)',[t.lead_id,req.session.userId]):{rows:[]};if(!leadAccess.rows.length)return {forbidden:true};}const keys=Object.keys(patch);if(!keys.length)return t;const vals=keys.map(k=>patch[k]);vals.push(id);const sets=keys.map((k,i)=>k+'=$'+(i+1));if(patch.status==='completed')sets.push('completed_at=NOW()');if(patch.status==='pending')sets.push('completed_at=NULL');sets.push('updated_at=NOW()');const u=await db.query('UPDATE follow_up_tasks SET '+sets.join(',')+' WHERE id=$'+vals.length+' RETURNING *',vals);await addActivity(db,req,{lead_id:t.lead_id,customer_id:t.customer_id,type:'follow_up_updated',title:'Follow-up '+(patch.status||'updated'),notes:patch.result_notes||null});await addAudit(db,req,'update','follow_up_task',id,'Updated '+t.task_code);return u.rows[0];});if(!result)return res.status(404).json({error:'Task not found'});if(result.forbidden)return res.status(403).json({error:'You can only update your assigned follow-ups.'});res.json({success:true,task:result});}
 catch(e){console.error('[CRM FOLLOWUP UPDATE]',e.message);res.status(500).json({error:'Could not update follow-up.'});}
});

// Customer directory and 360 profile
router.get('/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=Math.min(100,Math.max(1,parseInt(req.query.limit,10)||20)),offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(isAgent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}
 const rows=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.id DESC LIMIT '+limit+' OFFSET '+offset,args),total=await p.query('SELECT COUNT(*)::int AS count FROM customer_profiles c WHERE '+where,args),count=total.rows[0].count;res.json({customers:rows.rows,page,total:count,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM CUSTOMERS]',e.message);res.status(500).json({error:'Failed to load customers.'});}
});
router.post('/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const name=String(req.body.full_name||'').trim(),phone=String(req.body.phone||'').trim();if(!name||!phone)return res.status(400).json({error:'Name and phone are required.'});
 try{const digits=phone.replace(/\D/g,'');const duplicate=await p.query("SELECT id,assigned_to,customer_code FROM customer_profiles WHERE right(regexp_replace(COALESCE(phone,''),'\\D','','g'),10)=right($1,10) AND deal_status<>'inactive' ORDER BY id LIMIT 1",[digits]);if(duplicate.rows.length){const existing=duplicate.rows[0];if(isAgent(req)&&Number(existing.assigned_to)!==Number(req.session.userId))return res.status(409).json({error:'A customer profile already exists for this phone number.'});return res.status(409).json({error:'A customer profile already exists for this phone number.',customer_id:existing.id,customer_code:existing.customer_code});}const r=await p.query('INSERT INTO customer_profiles(customer_code,full_name,phone,alt_phone,email,address,city,preferred_locations,budget_range,property_interests,deal_status,assigned_to,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *',['SV-CUST-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(2).toString('hex').toUpperCase(),name,phone,req.body.alt_phone||null,req.body.email||null,req.body.address||null,req.body.city||'Hyderabad',req.body.preferred_locations||null,req.body.budget_range||null,req.body.property_interests||null,req.body.deal_status||'active',isAgent(req)?req.session.userId:(idOf(req.body.assigned_to)||null),req.body.notes||null]);await addAudit(p,req,'create','customer_profile',r.rows[0].id,'Created customer profile');res.status(201).json({success:true,customer_id:r.rows[0].id,customer_code:r.rows[0].customer_code,customer:r.rows[0]});}
 catch(e){console.error('[CRM CUSTOMER CREATE]',e.message);res.status(500).json({error:'Could not create customer profile.'});}
});
router.get('/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.params.id);if(!id)return res.status(400).json({error:'Invalid customer id.'});
 try{const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),c=r.rows[0];if(!c)return res.status(404).json({error:'Customer not found'});if(isAgent(req)&&Number(c.assigned_to)!==Number(req.session.userId))return res.status(403).json({error:'Access denied'});const userId=isAgent(req)?req.session.userId:null;const [leads,activities,tasks]=await Promise.all([p.query('SELECT * FROM leads WHERE customer_id=$1 AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2) ORDER BY created_at DESC',[id,userId]),p.query('SELECT * FROM lead_activities WHERE customer_id=$1 AND ($2::bigint IS NULL OR user_id=$2 OR lead_id IN(SELECT id FROM leads WHERE assigned_to=$2 OR assigned_agent_id=$2)) ORDER BY created_at DESC LIMIT 100',[id,userId]),p.query('SELECT * FROM follow_up_tasks WHERE customer_id=$1 AND ($2::bigint IS NULL OR assigned_to=$2 OR lead_id IN(SELECT id FROM leads WHERE assigned_to=$2 OR assigned_agent_id=$2)) ORDER BY scheduled_at DESC LIMIT 100',[id,userId])]);res.json({customer:c,leads:leads.rows,activities:activities.rows,tasks:tasks.rows});}
 catch(e){console.error('[CRM CUSTOMER DETAIL]',e.message);res.status(500).json({error:'Failed to load customer profile.'});}
});
router.post('/leads/:id/convert-to-customer',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.params.id);if(!id)return res.status(400).json({error:'Invalid lead id.'});
 try{const c=await tx(p,async db=>{const l=await getLead(db,id);if(!l)return null;if(!canSeeLead(l,req))return {forbidden:true};const phone=String(l.phone||l.phone_number||'').replace(/\D/g,'');const existing=await db.query("SELECT * FROM customer_profiles WHERE regexp_replace(phone,'\\D','','g')=$1 ORDER BY id LIMIT 1",[phone]);let customer=existing.rows[0];if(!customer){const r=await db.query("INSERT INTO customer_profiles(customer_code,lead_id,full_name,phone,email,city,preferred_locations,budget_range,property_interests,deal_status,assigned_to,notes) VALUES($1,$2,$3,$4,$5,'Hyderabad',$6,$7,$8,'active',$9,$10) RETURNING *",['SV-CUST-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(2).toString('hex').toUpperCase(),id,l.customer_name||l.full_name,l.phone||l.phone_number,l.email||null,l.preferred_location||null,l.budget||null,l.property_category||l.property_requirement||null,l.assigned_to||l.assigned_agent_id||null,l.message||null]);customer=r.rows[0];}await db.query('UPDATE leads SET customer_id=$1,updated_at=NOW() WHERE id=$2',[customer.id,id]);await addActivity(db,req,{lead_id:id,customer_id:customer.id,type:'customer_conversion',title:'Lead converted to customer profile'});await addAudit(db,req,'convert','lead',id,'Converted to '+customer.customer_code);return customer;});if(!c)return res.status(404).json({error:'Lead not found'});if(c.forbidden)return res.status(403).json({error:'Cannot convert an unassigned lead.'});res.json({success:true,customer_id:c.id,customer_code:c.customer_code,customer:c});}
 catch(e){console.error('[CRM CONVERT]',e.message);res.status(500).json({error:'Could not convert lead.'});}
});
router.post('/customers/merge',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;const primary=idOf(req.body.primary_id),duplicate=idOf(req.body.duplicate_id);if(!primary||!duplicate||primary===duplicate)return res.status(400).json({error:'Choose two different customer records.'});
 try{const result=await tx(p,async db=>{const a=await db.query('SELECT id FROM customer_profiles WHERE id=$1 FOR UPDATE',[primary]),b=await db.query('SELECT id FROM customer_profiles WHERE id=$1 FOR UPDATE',[duplicate]);if(!a.rows.length||!b.rows.length)return null;await db.query('UPDATE leads SET customer_id=$1 WHERE customer_id=$2',[primary,duplicate]);await db.query('UPDATE follow_up_tasks SET customer_id=$1 WHERE customer_id=$2',[primary,duplicate]);await db.query('UPDATE lead_activities SET customer_id=$1 WHERE customer_id=$2',[primary,duplicate]);await db.query("UPDATE customer_profiles SET merged_into_id=$1,deal_status='inactive',updated_at=NOW() WHERE id=$2",[primary,duplicate]);await addActivity(db,req,{customer_id:primary,type:'customer_merged',title:'Duplicate customer profile merged',notes:req.body.reason||('Merged customer #'+duplicate)});await addAudit(db,req,'merge','customer_profile',duplicate,'Merged into #'+primary);return true;});if(!result)return res.status(404).json({error:'Customer not found'});res.json({success:true,primary_id:primary,merged_id:duplicate});}
 catch(e){console.error('[CRM MERGE]',e.message);res.status(500).json({error:'Could not merge customers.'});}
});

// Employee accounts: only the Super Admin may create, edit, disable, or reset them.
router.get('/employees',requireSuperAdmin,async(req,res)=>{const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.json({employees:r.rows});}catch(e){console.error('[CRM EMPLOYEES]',e.message);res.status(500).json({error:'Failed to load staff accounts.'});}});
router.post('/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;const name=String(req.body.name||'').trim(),email=String(req.body.email||'').trim().toLowerCase(),password=String(req.body.password||''),role=String(req.body.role||'agent').toLowerCase();if(!name||!email||password.length<10||!ROLE_SET.has(role))return res.status(400).json({error:'Provide name, valid email, password of at least 10 characters, and role admin or agent.'});
 try{const hash=await bcrypt.hash(password,12),r=await p.query('INSERT INTO users(name,email,password_hash,role,is_active,phone,designation,team_id) VALUES($1,$2,$3,$4,1,$5,$6,$7) RETURNING id,name,email,role,is_active,phone,designation,team_id',[name,email,hash,role,req.body.phone||null,req.body.designation||null,idOf(req.body.team_id)]);await addAudit(p,req,'create','user',r.rows[0].id,'Created '+role+' account '+email);res.status(201).json({success:true,employee:r.rows[0]});}
 catch(e){if(e.code==='23505')return res.status(409).json({error:'An account with this email already exists.'});console.error('[CRM EMPLOYEE CREATE]',e.message);res.status(500).json({error:'Could not create staff account.'});}
});
router.patch('/employees/:id',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.params.id);if(!id)return res.status(400).json({error:'Invalid employee id.'});const patch={};['name','role','is_active','phone','designation','team_id'].forEach(k=>{if(req.body[k]!==undefined)patch[k]=k==='team_id'?idOf(req.body[k]):(k==='is_active'?(['1',1,true,'true','on'].includes(req.body[k])?1:0):(k==='role'?String(req.body[k]).toLowerCase():req.body[k]));});if(patch.role&&!ROLE_SET.has(String(patch.role)))return res.status(400).json({error:'Role must be admin or agent.'});
 try{const result=await tx(p,async db=>{const r=await db.query('SELECT id,role FROM users WHERE id=$1 FOR UPDATE',[id]),u=r.rows[0];if(!u)return null;if(u.role==='superadmin'&&((patch.role&&patch.role!=='superadmin')||(patch.is_active!==undefined&&!Number(patch.is_active))))return {protected:true};const keys=Object.keys(patch);if(!keys.length)return u;const vals=keys.map(k=>patch[k]);vals.push(id);const q=await db.query('UPDATE users SET '+keys.map((k,i)=>k+'=$'+(i+1)).join(',')+',updated_at=NOW() WHERE id=$'+vals.length+' RETURNING id,name,email,role,is_active,phone,designation,team_id',vals);await addAudit(db,req,'update','user',id,'Updated staff account');return q.rows[0];});if(!result)return res.status(404).json({error:'Employee not found'});if(result.protected)return res.status(400).json({error:'Super Admin cannot be demoted or deactivated.'});res.json({success:true,employee:result});}
 catch(e){console.error('[CRM EMPLOYEE UPDATE]',e.message);res.status(500).json({error:'Could not update staff account.'});}
});
router.post('/employees/:id/reset-password',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=idOf(req.params.id),password=String(req.body.new_password||'');if(!id||password.length<10)return res.status(400).json({error:'Use a valid employee id and password of at least 10 characters.'});
 try{const hash=await bcrypt.hash(password,12),r=await p.query('UPDATE users SET password_hash=$1,updated_at=NOW() WHERE id=$2 RETURNING id',[hash,id]);if(!r.rows.length)return res.status(404).json({error:'Employee not found'});await addAudit(p,req,'password_reset','user',id,'Super Admin reset staff password');res.json({success:true});}
 catch(e){console.error('[CRM PASSWORD RESET]',e.message);res.status(500).json({error:'Could not reset password.'});}
});

// Manual lead creation from the CRM pipeline modal.
router.post('/leads',(req,res,next)=>gate(req,res,next,'leads',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 const name=String(req.body.customer_name||req.body.full_name||'').trim(),raw=String(req.body.phone||req.body.phone_number||'').trim();
 if(!name||!raw)return res.status(400).json({error:'Customer name and phone are required.'});
 const digits=raw.replace(/\D/g,''),phone=digits.length===12&&digits.startsWith('91')?digits.slice(2):(digits.length>=10?digits.slice(-10):raw);
 const role=String(req.session.userRole||'').toLowerCase(),requested=idOf(req.body.assigned_agent_id||req.body.assigned_to);
 if(role==='agent'&&requested&&requested!==Number(req.session.userId))return res.status(403).json({error:'Agents can only assign leads to themselves.'});
 const assignedAgent=role==='agent'?Number(req.session.userId):requested;
 const source=String(req.body.source||'phone').toLowerCase().replace(/[\s_-]+/g,'');
 const sourceValue=source.includes('walk')||source.includes('office')?'walkin':source.includes('refer')?'referral':source.includes('chat')?'chatbot':source.includes('web')||source.includes('site')||source.includes('form')?'website':'phone';
 const status=normalize(req.body.status||'new');if(!STAGE_SET.has(status))return res.status(400).json({error:'Invalid lead status.'});
 try{
  const result=await tx(p,async db=>{
   const code='SV-LEAD-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
   const category=req.body.property_requirement||req.body.property_category||'Residential Plot';
   const r=await db.query('INSERT INTO leads(lead_code,customer_name,full_name,phone,phone_number,email,property_category,property_requirement,budget,preferred_location,message,source,status,priority,assigned_agent_id,assigned_to) VALUES($1,$2,$2,$3,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING id,lead_code',[code,name,phone,req.body.email||null,category,req.body.budget||'Consult / Market Price',req.body.preferred_location||'Hyderabad',req.body.notes||req.body.message||null,sourceValue,status,req.body.priority||'medium',assignedAgent]);
   await addActivity(db,req,{lead_id:r.rows[0].id,type:'note',title:'Lead Created',notes:'Created manually via CRM'});
   await addAudit(db,req,'create','lead',r.rows[0].id,'Created '+code+' for '+name);
   return r.rows[0];
  });
  res.status(201).json({success:true,message:'Lead created successfully',lead_id:result.id,lead_code:result.lead_code});
 }catch(e){console.error('[CRM LEAD CREATE]',e.message);res.status(500).json({error:'Failed to create lead.'});}
});

// Bulk actions and activity logging
router.post('/leads/bulk-assign',(req,res,next)=>gate(req,res,next,'leads',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const ids=Array.isArray(req.body.lead_ids)?req.body.lead_ids.map(idOf).filter(Boolean):[],agentId=req.body.agent_id?idOf(req.body.agent_id):null;if(!ids.length)return res.status(400).json({error:'Select at least one lead.'});
 try{const rows=await tx(p,async db=>{if(agentId){const a=await db.query("SELECT id FROM users WHERE id=$1 AND role='agent' AND is_active=1",[agentId]);if(!a.rows.length)return {invalid:true};}const r=await db.query('UPDATE leads SET assigned_agent_id=$1,assigned_to=$1,updated_at=NOW() WHERE id=ANY($2::bigint[]) RETURNING id,customer_name',[agentId,ids]);for(const l of r.rows)await addActivity(db,req,{lead_id:l.id,type:'assignment',title:agentId?'Lead assigned to agent':'Lead unassigned',notes:l.customer_name});await addAudit(db,req,'bulk_assign','lead',ids.join(','),'Updated '+r.rows.length+' assignments');return r.rows;});if(rows.invalid)return res.status(400).json({error:'Choose an active agent account.'});res.json({success:true,updated:rows.length});}
 catch(e){console.error('[CRM BULK ASSIGN]',e.message);res.status(500).json({error:'Bulk assignment failed.'});}
});
router.post('/leads/bulk-status',(req,res,next)=>gate(req,res,next,'leads',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const ids=Array.isArray(req.body.lead_ids)?req.body.lead_ids.map(idOf).filter(Boolean):[],status=normalize(req.body.status);if(!ids.length||!STAGE_SET.has(status))return res.status(400).json({error:'Select leads and provide a valid status.'});
 try{const rows=await tx(p,async db=>{const r=await db.query('UPDATE leads SET status=$1,updated_at=NOW() WHERE id=ANY($2::bigint[]) RETURNING id,customer_name',[status,ids]);for(const l of r.rows)await addActivity(db,req,{lead_id:l.id,type:'status_change',title:'Bulk status changed to '+status,notes:'Bulk CRM update'});await addAudit(db,req,'bulk_status','lead',ids.join(','),'Updated '+r.rows.length+' leads to '+status);return r.rows;});res.json({success:true,updated:rows.length});}
 catch(e){console.error('[CRM BULK STATUS]',e.message);res.status(500).json({error:'Bulk status update failed.'});}
});
router.post('/activity/quick-log',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const title=String(req.body.title||'').trim(),type=String(req.body.activity_type||'note');if(!title)return res.status(400).json({error:'Activity title is required.'});
 try{const result=await tx(p,async db=>{const leadId=req.body.lead_id?idOf(req.body.lead_id):null;if(leadId){const l=await getLead(db,leadId);if(!l)return null;if(!canSeeLead(l,req))return {forbidden:true};}const customerId=req.body.customer_id?idOf(req.body.customer_id):null;if(isAgent(req)&&customerId){const own=await db.query('SELECT id FROM customer_profiles WHERE id=$1 AND assigned_to=$2',[customerId,req.session.userId]);if(!own.rows.length)return {forbidden:true};}const r=await db.query('INSERT INTO lead_activities(lead_id,customer_id,user_id,user_name,activity_type,title,notes,metadata) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING *',[leadId,customerId,req.session.userId,req.session.userName,type,title,req.body.notes||null,JSON.stringify({outcome:req.body.outcome||null})]);await addAudit(db,req,'create','lead_activity',r.rows[0].id,'Logged '+type);return r.rows[0];});if(!result)return res.status(404).json({error:'Lead not found'});if(result.forbidden)return res.status(403).json({error:'Unassigned lead.'});res.status(201).json({success:true,activity:result});}
 catch(e){console.error('[CRM ACTIVITY]',e.message);res.status(500).json({error:'Could not save activity.'});}
});

// Reports, CSV import, and duplicate checks
router.get('/analytics',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=req.query.range==='today'?1:req.query.range==='7d'?7:req.query.range==='all'?36500:req.query.range==='this_month'?31:30,args=[days];let scope='';if(isAgent(req)){args.push(req.session.userId);scope=' AND (assigned_to=$2 OR assigned_agent_id=$2)';}
 const [summary,stages,sources,visits]=await Promise.all([p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='new')::int AS new_count,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval"+scope,args),p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval"+scope+" GROUP BY status ORDER BY count DESC",args),p.query("SELECT source,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval"+scope+" GROUP BY source ORDER BY count DESC",args),p.query("SELECT COUNT(*)::int AS total FROM appointments WHERE created_at>=NOW()-($1::text||' days')::interval",[days])]);res.json({summary:summary.rows[0],stages:stages.rows,sources:sources.rows,siteVisits:visits.rows[0].total});}
 catch(e){console.error('[CRM ANALYTICS]',e.message);res.status(500).json({error:'Could not load analytics.'});}
});
router.post('/import/csv',(req,res,next)=>gate(req,res,next,'leads',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const raw=req.body.csv_data;if(typeof raw!=='string'||!raw.trim())return res.status(400).json({error:'csv_data is required.'});
 try{const lines=raw.split(/\r?\n/).filter(Boolean);if(lines.length<2)return res.status(400).json({error:'CSV needs a header and data rows.'});const h=csvRow(lines[0]).map(x=>x.toLowerCase().replace(/[^a-z0-9]+/g,'_')),idx=(...keys)=>keys.map(k=>h.indexOf(k)).find(i=>i>=0),ni=idx('customer_name','full_name','name'),pi=idx('phone','phone_number','mobile'),ei=idx('email'),bi=idx('budget'),li=idx('preferred_location','location'),ci=idx('property_category','property_requirement');if(ni===undefined||pi===undefined)return res.status(400).json({error:'CSV requires name and phone columns.'});
 const result=await tx(p,async db=>{let imported=0,skipped=0;for(const row of lines.slice(1).map(csvRow)){if(!row[ni]||!row[pi])continue;const phone=row[pi].trim(),dup=await db.query("SELECT id FROM leads WHERE regexp_replace(COALESCE(phone,phone_number,''),'\\D','','g')=$1 LIMIT 1",[phone.replace(/\D/g,'')]);if(dup.rows.length){skipped++;continue;}const code='SV-LEAD-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(2).toString('hex').toUpperCase();await db.query("INSERT INTO leads(lead_code,customer_name,full_name,phone,phone_number,email,budget,preferred_location,property_category,property_requirement,status,source) VALUES($1,$2,$2,$3,$3,$4,$5,$6,$7,$7,'new','csv_import')",[code,row[ni].trim(),phone,ei===undefined?null:row[ei]||null,bi===undefined?null:row[bi]||null,li===undefined?null:row[li]||null,ci===undefined?null:row[ci]||null]);imported++;}await addAudit(db,req,'csv_import','lead',null,'Imported '+imported+'; skipped duplicates '+skipped);return {imported,skipped};});res.json({success:true,...result});}
 catch(e){console.error('[CRM CSV IMPORT]',e.message);res.status(500).json({error:'CSV import failed.'});}
});
router.post('/leads/check-duplicate',(req,res,next)=>gate(req,res,next,'leads',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;const phone=String(req.body.phone||'').replace(/\D/g,''),email=String(req.body.email||'').trim().toLowerCase();if(!phone&&!email)return res.json({duplicate:false});
 try{const r=await p.query("SELECT id,lead_code,customer_name,phone,email,status FROM leads WHERE ($1<>'' AND regexp_replace(COALESCE(phone,phone_number,''),'\\D','','g') LIKE $2) OR ($3<>'' AND lower(COALESCE(email,''))=$3) ORDER BY id DESC LIMIT 5",[phone,phone?'%'+phone.slice(-10):'',email]);res.json({duplicate:r.rows.length>0,matches:r.rows});}
 catch(e){console.error('[CRM DUPLICATE]',e.message);res.status(500).json({error:'Duplicate check failed.'});}
});
module.exports = router;
