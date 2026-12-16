// Victoria Taxi API and Telegram webhook. Secrets: BOT_TOKEN,
// TELEGRAM_WEBHOOK_SECRET, DISPATCHER_CHAT_ID, DISPATCHER_API_TOKEN.
// Bind a D1 database as DB (apply migrations/0001_orders.sql first).
const PHONE = '+7 (920) 602-70-70';
const LABELS = {pending:'Ожидает диспетчера',accepted:'Принят диспетчером',assigned:'Машина назначена',en_route:'Машина в пути',completed:'Поездка завершена',cancelled:'Заказ отменён'};
const NEXT = {pending:['accepted','cancelled'],accepted:['assigned','cancelled'],assigned:['en_route','cancelled'],en_route:['completed','cancelled'],completed:[],cancelled:[]};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:cors(request)});
    if (url.pathname === '/health') return json({ok:true,service:'victoria-taxi-api',storage:!!env.DB},200,request);
    if (url.pathname.startsWith('/api/')) return api(request,env,url);
    if (url.pathname !== '/telegram-webhook') return new Response('Victoria Taxi API is running');
    if (request.method !== 'POST') return new Response('Method not allowed',{status:405});
    if (env.TELEGRAM_WEBHOOK_SECRET && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TELEGRAM_WEBHOOK_SECRET) return new Response('Forbidden',{status:403});
    if(Number(request.headers.get('content-length')||0)>20000)return new Response('Payload too large',{status:413});
    let update;
    try { const raw=await request.text();if(raw.length>20000)return new Response('Payload too large',{status:413});update=JSON.parse(raw); } catch { return new Response('Bad request',{status:400}); }
    if (!env.BOT_TOKEN) return new Response('Bot is not configured',{status:503});
    try {
      if(env.DB&&update.update_id!==undefined){const prior=await env.DB.prepare('SELECT update_id FROM processed_updates WHERE update_id=?').bind(String(update.update_id)).first();if(prior)return new Response('ok');}
      await handleUpdate(update,env);
      if(env.DB&&update.update_id!==undefined)await env.DB.prepare('INSERT OR IGNORE INTO processed_updates(update_id) VALUES(?)').bind(String(update.update_id)).run();
    } catch (error) { console.error('telegram_update_failed',String(error?.message||error).slice(0,120));return new Response('Temporary failure',{status:500}); }
    return new Response('ok');
  }
};

async function api(request,env,url){
  if (!env.DB) return json({error:'order_storage_unavailable'},503,request);
  if (request.method==='GET' && url.pathname==='/api/orders') {
    if (!authorized(request,env)) return json({error:'unauthorized'},401,request);
    const status=url.searchParams.get('status');
    const q=status?await env.DB.prepare('SELECT * FROM orders WHERE status=? ORDER BY created_at DESC LIMIT 100').bind(status).all():await env.DB.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100').all();
    return json({orders:q.results||[]},200,request);
  }
  const m=url.pathname.match(/^\/api\/orders\/([a-f0-9-]{36})$/i);
  if (request.method==='GET' && m) {
    const row=await env.DB.prepare('SELECT id,status,vehicle_label,created_at,updated_at FROM orders WHERE id=?').bind(m[1]).first();
    return row?json(row,200,request):json({error:'not_found'},404,request);
  }
  const sm=url.pathname.match(/^\/api\/orders\/([a-f0-9-]{36})\/status$/i);
  if(request.method==='PATCH'&&sm){
    if(!authorized(request,env))return json({error:'unauthorized'},401,request);
    let body;try{body=await request.json()}catch{return json({error:'bad_json'},400,request)}
    const next=String(body.status||'');if(!LABELS[next])return json({error:'invalid_status'},400,request);
    const old=await env.DB.prepare('SELECT status,customer_telegram_id FROM orders WHERE id=?').bind(sm[1]).first();
    if(!old)return json({error:'not_found'},404,request);
    if(!NEXT[old.status]?.includes(next))return json({error:'invalid_transition',status:old.status},409,request);
    const now=new Date().toISOString();
    const results=await env.DB.batch([
      env.DB.prepare('UPDATE orders SET status=?,vehicle_label=COALESCE(?,vehicle_label),updated_at=? WHERE id=? AND status=?').bind(next,body.vehicle_label?String(body.vehicle_label).slice(0,80):null,now,sm[1],old.status),
      env.DB.prepare('INSERT INTO order_events(order_id,old_status,new_status,actor,note) VALUES(?,?,?,?,?)').bind(sm[1],old.status,next,'dispatcher',body.note?String(body.note).slice(0,200):null)
    ]);
    if(results[0]?.meta?.changes!==1)return json({error:'concurrent_update'},409,request);
    if(env.BOT_TOKEN) await tg(env,'sendMessage',{chat_id:old.customer_telegram_id,text:`Заказ ${sm[1].slice(0,8)}: ${LABELS[next]}.${next==='assigned'&&body.vehicle_label?` Автомобиль: ${String(body.vehicle_label).slice(0,80)}.`:''}`});
    return json({id:sm[1],status:next,label:LABELS[next]},200,request);
  }
  return json({error:'not_found'},404,request);
}

function authorized(req,env){const token=env.DISPATCHER_API_TOKEN;return !!token&&req.headers.get('Authorization')===`Bearer ${token}`;}
function cors(req){const origin=req.headers.get('Origin')||'';const allowed='https://squatik.github.io';return {'Access-Control-Allow-Origin':origin===allowed?allowed:'null','Access-Control-Allow-Methods':'GET,PATCH,OPTIONS','Access-Control-Allow-Headers':'Authorization,Content-Type','Vary':'Origin'};}
function json(data,status,req){return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8',...cors(req)}})}

async function handleUpdate(u,env){
  if(u.callback_query)return callback(u.callback_query,env);
  const m=u.message;if(!m)return;
  const chat=String(m.chat?.id||'');if(!chat)return;
  const text=String(m.text||'');
  if(text.startsWith('/start')){await upsertCustomer(env,m);return menu(env,chat,'Здравствуйте! Это такси «Виктория» в Трубчевске. Выберите действие:');}
  if(text.startsWith('/id'))return send(env,chat,`Ваш Telegram chat ID: ${chat}`);
  if(m.web_app_data?.data)return createOrder(m,env);
  if(text==='/my' || text==='📍 Мой заказ')return myOrders(env,chat,false);
  if(text==='/history' || text==='🧾 История заказов')return myOrders(env,chat,true);
  if(text==='/help' || text==='❔ Помощь')return send(env,chat,`Напишите диспетчеру или позвоните ${PHONE}.`);
  if(text==='/about' || text==='ℹ️ О службе')return send(env,chat,`Такси «Виктория» — поездки по Трубчевску и окрестностям. Стоимость подтвердит диспетчер. Телефон: ${PHONE}.`);
  if(text==='☎️ Диспетчер')return send(env,chat,`Позвоните диспетчеру: ${PHONE}\nTelegram: @VictoriaTaxi32Bot`);
  return menu(env,chat,'Выберите действие в меню.');
}

async function createOrder(m,env){
  const chat=String(m.chat.id);let o;
  try{o=JSON.parse(m.web_app_data.data)}catch{return send(env,chat,`Не удалось прочитать заказ. Позвоните ${PHONE}.`)}
  const clean=(v,n)=>String(v||'').trim().replace(/[<>]/g,'').slice(0,n);
  const order={name:clean(o.name,60),phone:clean(o.phone,25),from:clean(o.from,180),to:clean(o.to,180)};
  if(!order.name||!/^\+?[\d ()-]{10,25}$/.test(order.phone)||!order.from||!order.to)return send(env,chat,`В заявке не хватает данных. Проверьте имя, телефон и адреса или позвоните ${PHONE}.`);
  const id=crypto.randomUUID(),key=clean(o.idempotency_key,80)||`${chat}:${clean(m.web_app_data.data,5000)}`;
  let status='pending';
  if(env.DB){
    await upsertCustomer(env,m,order.phone);
    try{
      await env.DB.prepare(`INSERT INTO orders(id,idempotency_key,customer_telegram_id,customer_name,phone,pickup_address,destination_address,payment_method,pickup_at,passenger_count,child_seat,comment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,key,chat,order.name,order.phone,order.from,order.to,clean(o.payment,100)||'Уточнить у диспетчера',clean(o.pickup_time,40)||null,Math.max(1,Math.min(4,Number(o.passengers)||1)),o.child_seat?1:0,clean(o.comment,500)).run();
      await env.DB.prepare("INSERT INTO order_events(order_id,new_status,actor) VALUES(?,'pending','customer')").bind(id).run();
    }catch(e){if(!String(e?.message).includes('UNIQUE'))throw e;const prior=await env.DB.prepare('SELECT id FROM orders WHERE idempotency_key=?').bind(key).first();if(prior)return send(env,chat,`Заявка ${prior.id.slice(0,8)} уже отправлена. Диспетчер свяжется с вами.`);throw e;}
  }
  const rows=['🚕 НОВАЯ ЗАЯВКА — ТАКСИ «ВИКТОРИЯ»',`Заказ: ${id}`,`Имя: ${order.name}`,`Телефон: ${order.phone}`,`Откуда: ${order.from}`,`Куда: ${order.to}`,`Оплата: ${clean(o.payment,100)||'не указана'}`,`Время: ${clean(o.pickup_time,40)||clean(o.when,100)||'как можно скорее'}`,`Пассажиры: ${Math.max(1,Math.min(4,Number(o.passengers)||1))}`,`Детское кресло: ${o.child_seat?'да':'нет'}`,`Комментарий: ${clean(o.comment,500)||'—'}`].join('\n');
  if(env.DISPATCHER_CHAT_ID){
    await send(env,env.DISPATCHER_CHAT_ID,rows,env.DB?{inline_keyboard:[[{text:'✅ Принять',callback_data:`s:${id}:accepted`},{text:'❌ Отменить',callback_data:`s:${id}:cancelled`}]]}:undefined);
    await send(env,chat,`✅ Заявка ${id.slice(0,8)} отправлена диспетчеру. Ожидайте подтверждения.`);
  }else await send(env,chat,`Диспетчер ещё не подключён к онлайн-заявкам. Позвоните ${PHONE}.`);
}

async function callback(c,env){
  const actor=String(c.from?.id||''),chat=String(c.message?.chat?.id||'');
  if(!env.DISPATCHER_CHAT_ID||chat!==String(env.DISPATCHER_CHAT_ID)||actor!==String(env.DISPATCHER_CHAT_ID))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Нет доступа'});
  const [,id,next]=String(c.data||'').split(':');if(!env.DB||!id||!NEXT[next])return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Действие недоступно'});
  const old=await env.DB.prepare('SELECT status,customer_telegram_id FROM orders WHERE id=?').bind(id).first();
  if(!old||!NEXT[old.status]?.includes(next))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Статус заказа уже изменился'});
  const r=await env.DB.batch([env.DB.prepare('UPDATE orders SET status=?,updated_at=? WHERE id=? AND status=?').bind(next,new Date().toISOString(),id,old.status),env.DB.prepare('INSERT INTO order_events(order_id,old_status,new_status,actor) VALUES(?,?,?,?)').bind(id,old.status,next,actor)]);
  if(r[0]?.meta?.changes!==1)return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказ уже обновлён'});
  await tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:LABELS[next]});
  await tg(env,'editMessageReplyMarkup',{chat_id:chat,message_id:c.message.message_id,reply_markup:{inline_keyboard:[]}});
  await send(env,old.customer_telegram_id,`Заказ ${id.slice(0,8)}: ${LABELS[next]}.`);
}

async function myOrders(env,chat,history){
  if(!env.DB)return send(env,chat,`История заказов пока недоступна. Телефон диспетчера: ${PHONE}`);
  const q=history?await env.DB.prepare('SELECT * FROM orders WHERE customer_telegram_id=? ORDER BY created_at DESC LIMIT 10').bind(chat).all():await env.DB.prepare("SELECT * FROM orders WHERE customer_telegram_id=? AND status IN ('pending','accepted','assigned','en_route') ORDER BY created_at DESC LIMIT 5").bind(chat).all();
  if(!q.results?.length)return send(env,chat,history?'Заказов пока нет.':'Активных заказов нет.');
  for(const o of q.results)await send(env,chat,`Заказ ${o.id.slice(0,8)} · ${LABELS[o.status]}\n${o.pickup_address} → ${o.destination_address}\n${o.vehicle_label?`Автомобиль: ${o.vehicle_label}\n`:''}Создан: ${o.created_at}`);
}
async function upsertCustomer(env,m,phone=null){if(!env.DB)return;await env.DB.prepare(`INSERT INTO customers(telegram_id,first_name,username,phone) VALUES(?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET first_name=excluded.first_name,username=excluded.username,phone=COALESCE(excluded.phone,customers.phone),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(String(m.from.id),String(m.from.first_name||'').slice(0,64),String(m.from.username||'').slice(0,64)||null,phone).run();}
async function menu(env,chat,text){return send(env,chat,text,{keyboard:[[{text:'🚕 Заказать такси',web_app:{url:env.MINI_APP_URL}}],[{text:'📍 Мой заказ'},{text:'🧾 История заказов'}],[{text:'☎️ Диспетчер'},{text:'❔ Помощь'}],[{text:'ℹ️ О службе'}]],resize_keyboard:true,is_persistent:true});}
async function send(env,chat,text,reply_markup){return tg(env,'sendMessage',{chat_id:chat,text,...(reply_markup?{reply_markup}:{})});}
async function tg(env,method,body){const r=await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)console.error('telegram_api_error',method,r.status);return r;}
