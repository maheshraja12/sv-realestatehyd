/**
 * Cloud-backed admin CRM pages. Mounted before the legacy SQLite admin router.
 */
const express = require('express');
const router = express.Router();
const { getPgPool } = require('../database/postgres');
const { requireAuth, requireSuperAdmin } = require('../middleware/auth');
router.use(requireAuth);
const poolFor = res => { const p=getPgPool(); if(!p)res.status(503).send('Persistent CRM database unavailable.'); return p; };
const agent = req => String(req.session.userRole||'').toLowerCase()==='agent';
async function gate(req,res,next,feature,agentAllowed){
 const role=String(req.session.userRole||'').toLowerCase();
 if(role==='superadmin')return next();
 if(role==='agent')return agentAllowed?next():res.redirect('/admin/leads');
 if(role!=='admin')return res.redirect('/admin/login');
 const p=poolFor(res);if(!p)return;
 try{const r=await p.query('SELECT value FROM settings WHERE key=$1',['admin_perm_'+feature]);if(['1','true'].includes(r.rows[0]?.value))return next();return res.redirect('/admin/leads');}
 catch(e){console.error('[CRM PAGE PERMISSION]',e.message);res.status(503).send('Could not verify CRM permissions.');}
}
async function tx(pool,fn){const c=await pool.connect();try{await c.query('BEGIN');const value=await fn(c);await c.query('COMMIT');return value;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
const stages=[['new','New Lead','#3b82f6'],['not_contacted','Not Contacted','#64748b'],['contacted','Contacted','#0ea5e9'],['qualified','Qualified','#8b5cf6'],['interested','Interested','#ec4899'],['site_visit_scheduled','Site Visit Scheduled','#f59e0b'],['site_visit_completed','Site Visit Completed','#10b981'],['negotiation','Negotiation','#f97316'],['booking_in_progress','Booking in Progress','#d97706'],['converted','Converted','#059669'],['lost','Lost','#ef4444'],['spam','Invalid / Spam','#6b7280']];
const rangeDays = r => r==='today'?1:r==='7d'?7:r==='all'?36500:r==='this_month'?31:30;
const dateLabel = r => r==='today'?'Today':r==='7d'?'7 Days':r==='all'?'All Time':r==='this_month'?'This Month':'30 Days';

// Super Admin module permissions are stored in PostgreSQL, not per-instance SQLite.
router.get('/settings',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{const [settingsRows,staffRows]=await Promise.all([p.query('SELECT key,value FROM settings'),p.query("SELECT id,name,email,role,last_login_at FROM users WHERE role='admin' ORDER BY id LIMIT 1")]);const settings={};settingsRows.rows.forEach(r=>settings[r.key]=r.value);const permissions={dashboard:false,properties:false,leads:true,appointments:false,interiors:false,cms:false,settings:false,crm:false,pipeline:false,customers:false,followups:false,employees:false,reports:false};Object.keys(permissions).forEach(k=>{if(k!=='leads')permissions[k]=['1','true'].includes(settings['admin_perm_'+k]);});res.render('admin/settings',{title:'Settings & Permissions — SV Real Estates Admin',settings,message:req.query.msg||null,error:req.query.err||null,staffUser:staffRows.rows[0]||null,adminPermissions:permissions,postgresConfigured:true,unreadNotifications:0});}
 catch(e){console.error('[CRM SETTINGS PAGE]',e.message);res.status(500).send('Could not load persistent settings.');}
});
router.post('/settings/permissions',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 const keys=['dashboard','properties','appointments','interiors','cms','settings','crm','pipeline','customers','followups','employees','reports'];
 try{await tx(p,async db=>{for(const key of keys){await db.query('INSERT INTO settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()',['admin_perm_'+key,req.body['perm_'+key]?'1':'0']);}await db.query("INSERT INTO settings(key,value,updated_at) VALUES('admin_perm_leads','1',NOW()) ON CONFLICT(key) DO UPDATE SET value='1',updated_at=NOW()");await db.query("INSERT INTO admin_audit_logs(user_id,user_name,action,entity_type,entity_id,details,ip_address) VALUES($1,$2,'update','permissions','admin', 'Updated Normal Admin module permissions',$3)",[req.session.userId,req.session.userName||'Super Admin',req.ip||null]);});res.redirect('/admin/settings?msg=Permissions+saved+successfully');}
 catch(e){console.error('[CRM SETTINGS SAVE]',e.message);res.redirect('/admin/settings?err=Failed+to+save+permissions');}
});

// Lead inbox: agents see only their assigned records; administrators see the full inbox.
router.get('/leads',async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,args=[];let where='TRUE';
  if(agent(req)){args.push(req.session.userId);where+=' AND (l.assigned_to= (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=agent(req)?await p.query('SELECT id,name FROM users WHERE id=$1',[req.session.userId]):await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const agentId=agent(req)?req.session.userId:null;
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE (l.customer_id=$1 OR l.phone=$2) AND ($3::bigint IS NULL OR l.assigned_to=$3 OR l.assigned_agent_id=$3) ORDER BY l.created_at DESC',[id,customer.phone,agentId]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE (a.customer_id=$1 OR a.phone=$2) AND ($3::bigint IS NULL OR a.assigned_agent_id=$3 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$3 OR assigned_agent_id=$3)) ORDER BY a.requested_date DESC',[id,customer.phone,agentId]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE (t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1)) AND ($2::bigint IS NULL OR t.assigned_to=$2 OR t.lead_id IN(SELECT id FROM leads WHERE assigned_to=$2 OR assigned_agent_id=$2)) ORDER BY t.scheduled_at DESC',[id,agentId]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE (a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1)) AND ($2::bigint IS NULL OR a.user_id=$2 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$2 OR assigned_agent_id=$2)) ORDER BY a.created_at DESC',[id,agentId])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+' OR l.assigned_agent_id= (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+')';}
  if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (l.customer_name ILIKE  (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+' OR l.phone ILIKE  (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+' OR l.email ILIKE  (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+' OR l.lead_code ILIKE  (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length+')';}
  if(req.query.status){args.push(String(req.query.status));where+=' AND l.status= (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length;}
  if(req.query.category){args.push(String(req.query.category));where+=' AND l.property_category= (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
+args.length;}
  const [total,rows,agents]=await Promise.all([
   p.query('SELECT COUNT(*)::int AS c FROM leads l WHERE '+where,args),
   p.query('SELECT l.*,p.title AS property_title,p.property_code,u.name AS agent_name FROM leads l LEFT JOIN properties p ON p.id=l.property_id LEFT JOIN users u ON u.id=COALESCE(l.assigned_to,l.assigned_agent_id) WHERE '+where+' ORDER BY l.created_at DESC LIMIT '+limit+' OFFSET '+offset,args),
   p.query("SELECT id,name FROM users WHERE is_active=1 AND role='agent' ORDER BY name")
  ]);
  const count=total.rows[0].c;res.render('admin/leads',{title:'Leads — SV Real Estates Admin',leads:rows.rows,agents:agent(req)?[{id:req.session.userId,name:req.session.userName}]:agents.rows,page,totalPages:Math.ceil(count/limit)||1,total:count,search:req.query.search||'',status:req.query.status||'',category:req.query.category||'',unreadNotifications:0});
 }catch(e){console.error('[CLOUD LEAD INBOX]',e.message);res.status(500).send('Could not load leads.');}
});
router.get('/leads/:id',async(req,res)=>{
 const p=poolFor(res);if(!p)return;const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/leads');
 try{
  const r=await p.query('SELECT l.*,p.title AS property_title,p.property_code,p.price AS property_price,p.category AS property_cat,p.locality AS property_locality,u.name AS agent_name FROM leads l LEFT JOIN properties p ON p.id=l.property_id LEFT JOIN users u ON u.id=COALESCE(l.assigned_to,l.assigned_agent_id) WHERE l.id=$1',[id]),lead=r.rows[0];
  if(!lead|| (agent(req)&&Number(lead.assigned_to||lead.assigned_agent_id)!==Number(req.session.userId)))return res.redirect('/admin/leads');
  const [acts,appointments,agents]=await Promise.all([
   p.query('SELECT a.*,u.name AS user_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.lead_id=$1 ORDER BY a.created_at DESC',[id]),
   p.query('SELECT * FROM appointments WHERE lead_id=$1 ORDER BY created_at DESC',[id]),
   p.query("SELECT id,name FROM users WHERE is_active=1 AND role='agent' ORDER BY name")
  ]);
  const notes=acts.rows.filter(a=>a.activity_type!=='status_change').map(a=>({id:a.id,note:a.notes||a.title,note_type:a.activity_type,user_name:a.user_name||a.user_name,created_at:a.created_at}));
  const statusHistory=acts.rows.filter(a=>a.activity_type==='status_change').map(a=>({old_status:a.metadata?.old_status||'',new_status:a.metadata?.new_status||a.title,changed_by_name:a.user_name,created_at:a.created_at}));
  res.render('admin/lead-detail',{title:'Lead: '+lead.customer_name+' — SV Real Estates Admin',lead,notes,statusHistory,appointments:appointments.rows,agents:agent(req)?[{id:req.session.userId,name:req.session.userName}]:agents.rows,unreadNotifications:0});
 }catch(e){console.error('[CLOUD LEAD DETAIL]',e.message);res.status(500).send('Could not load lead details.');}
});

router.get('/crm', (req,res,next)=>gate(req,res,next,'crm',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;
 try{
  const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',agentId=agent(req)?req.session.userId:null;
  const [stats,stageRows,tasks,activities]=await Promise.all([
   p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COALESCE(SUM(estimated_budget_val) FILTER(WHERE status NOT IN ('converted','lost','spam')),0)::numeric AS pipeline_value FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval AND ($2::bigint IS NULL OR assigned_to=$2 OR assigned_agent_id=$2)",[days,agentId]),
   p.query("SELECT status,COUNT(*)::int AS count FROM leads WHERE ($1::bigint IS NULL OR assigned_to=$1 OR assigned_agent_id=$1) GROUP BY status",[agentId]),
   p.query("SELECT t.*,l.customer_name,l.phone FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1) ORDER BY t.scheduled_at ASC LIMIT 6",[agentId]),
   p.query("SELECT a.* FROM lead_activities a WHERE ($1::bigint IS NULL OR a.user_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE assigned_to=$1 OR assigned_agent_id=$1)) ORDER BY a.created_at DESC LIMIT 6",[agentId])
  ]);
  const s=stats.rows[0]||{},stagesOut=stages.map(x=>({id:x[0],name:x[1],color:x[2],count:(stageRows.rows.find(y=>y.status===x[0])||{}).count||0}));
  const visits=await p.query("SELECT COUNT(*)::int AS c FROM appointments a LEFT JOIN leads l ON l.id=a.lead_id WHERE a.status IN ('requested','confirmed') AND ($1::bigint IS NULL OR a.assigned_agent_id=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const overdue=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at<NOW() AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  const today=await p.query("SELECT COUNT(*)::int AS c FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id WHERE t.scheduled_at::date=CURRENT_DATE AND t.status='pending' AND ($1::bigint IS NULL OR t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)",[agentId]);
  res.render('admin/crm-overview',{title:'CRM Overview — SV Real Estates Admin',range,rangeName:dateLabel(range),kpis:{totalLeads:s.total||0,pipelineValue:Number(s.pipeline_value||0),overdueFollowups:overdue.rows[0].c,todayFollowups:today.rows[0].c,siteVisits:visits.rows[0].c,conversionRate:s.total?((s.converted/s.total)*100).toFixed(1):0},stages:stagesOut,pendingTasks:tasks.rows,recentActivities:activities.rows});
 }catch(e){console.error('[CRM PAGE OVERVIEW]',e.message);res.status(500).send('Could not load CRM overview.');}
});
router.get('/crm/pipeline',(req,res,next)=>gate(req,res,next,'pipeline',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT id,name FROM users WHERE is_active=1 AND role IN ('admin','agent','superadmin') ORDER BY name");res.render('admin/crm-pipeline',{title:'Sales Pipeline (12 Stages) — SV Real Estates Admin',agents:r.rows});}catch(e){console.error('[CRM PAGE PIPELINE]',e.message);res.status(500).send('Could not load sales pipeline.');}
});
router.get('/crm/customers',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=20,offset=(page-1)*limit,args=[];let where="c.deal_status <> 'inactive'";if(agent(req)){args.push(req.session.userId);where+=' AND c.assigned_to=$'+args.length;}if(req.query.search){args.push('%'+String(req.query.search).slice(0,100)+'%');where+=' AND (c.full_name ILIKE $'+args.length+' OR c.phone ILIKE $'+args.length+' OR c.customer_code ILIKE $'+args.length+')';}if(req.query.deal_status){args.push(String(req.query.deal_status));where+=' AND c.deal_status=$'+args.length;}
 const total=await p.query('SELECT COUNT(*)::int AS c FROM customer_profiles c WHERE '+where,args),rows=await p.query('SELECT c.*,u.name AS assigned_agent_name,(SELECT COUNT(*)::int FROM leads l WHERE l.customer_id=c.id) AS total_enquiries FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE '+where+' ORDER BY c.updated_at DESC LIMIT '+limit+' OFFSET '+offset,args);const count=total.rows[0].c;res.render('admin/crm-customers',{title:'Customer Management — SV Real Estates Admin',customers:rows.rows,total:count,page,totalPages:Math.ceil(count/limit)||1,search:req.query.search||'',deal_status:req.query.deal_status||''});}
 catch(e){console.error('[CRM PAGE CUSTOMERS]',e.message);res.status(500).send('Could not load customer directory.');}
});
router.get('/crm/customers/:id',(req,res,next)=>gate(req,res,next,'customers',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.redirect('/admin/crm/customers');const r=await p.query('SELECT c.*,u.name AS assigned_agent_name FROM customer_profiles c LEFT JOIN users u ON u.id=c.assigned_to WHERE c.id=$1',[id]),customer=r.rows[0];if(!customer)return res.redirect('/admin/crm/customers');if(agent(req)&&Number(customer.assigned_to)!==Number(req.session.userId))return res.redirect('/admin/crm/customers');
 const [leads,appointments,followups,activities]=await Promise.all([p.query('SELECT l.*,p.title AS property_title FROM leads l LEFT JOIN properties p ON p.id=l.property_id WHERE l.customer_id=$1 OR l.phone=$2 ORDER BY l.created_at DESC',[id,customer.phone]),p.query('SELECT a.*,p.title AS property_title,u.name AS agent_name FROM appointments a LEFT JOIN properties p ON p.id=a.property_id LEFT JOIN users u ON u.id=a.assigned_agent_id WHERE a.customer_id=$1 OR a.phone=$2 ORDER BY a.requested_date DESC',[id,customer.phone]),p.query('SELECT t.*,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.customer_id=$1 OR t.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY t.scheduled_at DESC',[id]),p.query('SELECT a.*,u.name AS staff_name FROM lead_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.customer_id=$1 OR a.lead_id IN(SELECT id FROM leads WHERE customer_id=$1) ORDER BY a.created_at DESC',[id])]);
 res.render('admin/crm-customer-detail',{title:customer.full_name+' — Customer 360',customer,leads:leads.rows,appointments:appointments.rows,followups:followups.rows,activities:activities.rows});}
 catch(e){console.error('[CRM PAGE CUSTOMER DETAIL]',e.message);res.status(500).send('Could not load customer profile.');}
});
router.get('/crm/followups',(req,res,next)=>gate(req,res,next,'followups',true),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const tab=req.query.tab||'today',args=[];let where='TRUE';if(agent(req)){args.push(req.session.userId);where+=' AND (t.assigned_to=$1 OR l.assigned_to=$1 OR l.assigned_agent_id=$1)';}if(tab==='today')where+=" AND t.scheduled_at::date=CURRENT_DATE AND t.status='pending'";else if(tab==='overdue')where+=" AND t.scheduled_at<NOW() AND t.status='pending'";else if(tab==='upcoming')where+=" AND t.scheduled_at>NOW() AND t.status='pending'";else if(tab==='completed')where+=" AND t.status='completed'";
 const tasks=await p.query('SELECT t.*,l.lead_code,l.customer_name,l.phone,l.status AS lead_status,u.name AS assigned_agent_name FROM follow_up_tasks t LEFT JOIN leads l ON l.id=t.lead_id LEFT JOIN users u ON u.id=t.assigned_to WHERE '+where+' ORDER BY t.scheduled_at ASC LIMIT 500',args);
 const counts=await p.query("SELECT COUNT(*) FILTER(WHERE scheduled_at::date=CURRENT_DATE AND status='pending')::int AS today,COUNT(*) FILTER(WHERE scheduled_at<NOW() AND status='pending')::int AS overdue,COUNT(*) FILTER(WHERE scheduled_at>NOW() AND status='pending')::int AS upcoming,COUNT(*) FILTER(WHERE status='completed')::int AS completed,COUNT(*)::int AS all FROM follow_up_tasks"+(agent(req)?' WHERE assigned_to=$1':'') ,agent(req)?[req.session.userId]:[]);
 res.render('admin/crm-followups',{title:'Follow-up Manager — SV Real Estates Admin',tasks:tasks.rows,counts:counts.rows[0],currentTab:tab});}
 catch(e){console.error('[CRM PAGE FOLLOWUPS]',e.message);res.status(500).send('Could not load follow-up manager.');}
});
router.get('/crm/employees',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query("SELECT u.id,u.name,u.email,u.role,u.is_active,u.phone,u.designation,u.team_id,t.name AS team_name,(SELECT COUNT(*)::int FROM leads l WHERE l.assigned_to=u.id OR l.assigned_agent_id=u.id) AS assigned_leads_count,(SELECT COUNT(*)::int FROM follow_up_tasks f WHERE f.assigned_to=u.id AND f.status='pending') AS pending_tasks_count,(SELECT COUNT(*)::int FROM appointments a WHERE a.assigned_agent_id=u.id AND a.status='completed') AS completed_visits_count,(SELECT COUNT(*)::int FROM leads l WHERE (l.assigned_to=u.id OR l.assigned_agent_id=u.id) AND l.status='converted') AS converted_count FROM users u LEFT JOIN crm_teams t ON t.id=u.team_id ORDER BY CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id");res.render('admin/crm-employees',{title:'Employees & Teams — SV Real Estates Admin',employees:r.rows});}
 catch(e){console.error('[CRM PAGE EMPLOYEES]',e.message);res.status(500).send('Could not load staff accounts.');}
});
router.get('/crm/reports',(req,res,next)=>gate(req,res,next,'reports',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const days=rangeDays(req.query.range||'30d'),range=req.query.range||'30d',args=[days];const [stats,stageRows,sources,leader]=await Promise.all([
 p.query("SELECT COUNT(*)::int AS total,COUNT(*) FILTER(WHERE status='converted')::int AS converted,COUNT(*) FILTER(WHERE status IN('negotiation','booking_in_progress','interested'))::int AS active FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval",args),
 p.query('SELECT status,COUNT(*)::int AS count FROM leads GROUP BY status'),
 p.query("SELECT COALESCE(source,'website') AS source_name,COUNT(*)::int AS count FROM leads WHERE created_at>=NOW()-($1::text||' days')::interval GROUP BY source ORDER BY count DESC",args),
 p.query("SELECT u.id,u.name,COUNT(l.id)::int AS total_handled,COUNT(l.id) FILTER(WHERE l.status='converted')::int AS converted_count,COUNT(l.id) FILTER(WHERE l.status IN('site_visit_scheduled','site_visit_completed'))::int AS visits_count FROM users u JOIN leads l ON l.assigned_to=u.id OR l.assigned_agent_id=u.id WHERE l.created_at>=NOW()-($1::text||' days')::interval GROUP BY u.id,u.name ORDER BY converted_count DESC,total_handled DESC LIMIT 5",args)
 ]);
 const site=await p.query("SELECT COUNT(*)::int AS c FROM appointments WHERE status='completed' AND created_at>=NOW()-($1::text||' days')::interval",args),total=stats.rows[0].total||0,converted=stats.rows[0].converted||0;
 const funnel=stages.map(s=>({id:s[0],name:s[1],color:s[2],count:(stageRows.rows.find(r=>r.status===s[0])||{}).count||0}));
 res.render('admin/crm-reports',{title:'CRM Reports & Analytics — SV Real Estates Admin',range,analytics:{kpis:{totalLeads:total,conversionRate:total?((converted/total)*100).toFixed(1):0,siteVisitsDone:site.rows[0].c,activeDeals:stats.rows[0].active},funnel,sources:sources.rows.length?sources.rows:[{source_name:'website',count:total}],leaderboard:leader.rows}});
 }catch(e){console.error('[CRM PAGE REPORTS]',e.message);res.status(500).send('Could not load CRM reports.');}
});
router.get('/crm/import-export',(req,res,next)=>gate(req,res,next,'crm',false),async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const r=await p.query('SELECT COUNT(*)::int AS c FROM leads');res.render('admin/crm-import-export',{title:'Import & Export — SV Real Estates Admin',totalLeads:r.rows[0].c});}catch(e){console.error('[CRM PAGE IMPORT]',e.message);res.status(500).send('Could not load CRM import/export.');}
});
router.get('/crm/audit-logs',requireSuperAdmin,async(req,res)=>{
 const p=poolFor(res);if(!p)return;try{const page=Math.max(1,parseInt(req.query.page,10)||1),limit=25,offset=(page-1)*limit,total=await p.query('SELECT COUNT(*)::int AS c FROM admin_audit_logs'),logs=await p.query('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]),count=total.rows[0].c;res.render('admin/crm-audit-logs',{title:'Audit Logs — SV Real Estates Admin',logs:logs.rows,total:count,page,totalPages:Math.ceil(count/limit)||1});}
 catch(e){console.error('[CRM PAGE AUDIT]',e.message);res.status(500).send('Could not load audit logs.');}
});
module.exports = router;
