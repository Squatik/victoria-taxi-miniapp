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
    const webhookSecret=env.TELEGRAM_WEBHOOK_SECRET||env.WEBHOOK_SECRET;
    if (webhookSecret && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== webhookSecret) return new Response('Forbidden',{status:403});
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
    const search=String(url.searchParams.get('q')||'').slice(0,40);
    const q=await env.DB.prepare(`SELECT id,customer_name,phone,pickup_address,destination_address,payment_method,pickup_at,passenger_count,child_seat,comment,status,vehicle_id,vehicle_label,created_at,updated_at FROM orders WHERE (?='' OR status=?) AND (?='' OR id LIKE ? OR customer_name LIKE ? OR phone LIKE ?) ORDER BY created_at DESC LIMIT 100`).bind(status||'',status||'',search,`%${search}%`,`%${search}%`,`%${search}%`).all();
    return json({orders:q.results||[]},200,request);
  }
  if(request.method==='GET'&&(url.pathname.match(/^\/api\/orders\/[a-f0-9-]{36}\/events$/i))){
    if(!authorized(request,env))return json({error:'unauthorized'},401,request);
    const id=url.pathname.split('/')[3],events=await env.DB.prepare('SELECT old_status,new_status,actor,note,created_at FROM order_events WHERE order_id=? ORDER BY id').bind(id).all();return json({events:events.results||[]},200,request);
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
    let vehicle=null;if(next==='assigned'){
      vehicle=await env.DB.prepare('SELECT id,label FROM vehicles WHERE id=? AND is_active=1').bind(String(body.vehicle_id||'')).first();
      if(!vehicle)return json({error:'vehicle_required'},400,request);
    }
    const old=await env.DB.prepare('SELECT status,customer_telegram_id,vehicle_id FROM orders WHERE id=?').bind(sm[1]).first();
    if(!old)return json({error:'not_found'},404,request);
    if(!NEXT[old.status]?.includes(next))return json({error:'invalid_transition',status:old.status},409,request);
    const now=new Date().toISOString();
    let results;
    try { results=await env.DB.batch([
      env.DB.prepare('UPDATE orders SET status=?,vehicle_id=COALESCE(?,vehicle_id),vehicle_label=COALESCE(?,vehicle_label),updated_at=? WHERE id=? AND status=?').bind(next,vehicle?.id||null,vehicle?.label||null,now,sm[1],old.status),
      env.DB.prepare('INSERT INTO order_events(order_id,old_status,new_status,actor,note) VALUES(?,?,?,?,?)').bind(sm[1],old.status,next,'dispatcher',body.note?String(body.note).slice(0,200):null)
    ]); } catch { return json({error:'vehicle_unavailable'},409,request); }
    if(results[0]?.meta?.changes!==1)return json({error:'concurrent_update'},409,request);
    if(env.BOT_TOKEN) await tg(env,'sendMessage',{chat_id:old.customer_telegram_id,text:`Заказ ${sm[1].slice(0,8)}: ${LABELS[next]}.${vehicle?` Автомобиль: ${vehicle.label}.`:''}`});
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
  if((text.startsWith('/dispatch')||text.startsWith('/find'))&&chat===String(env.DISPATCHER_CHAT_ID))return dispatcherList(env,chat,text);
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
  if(env.DB){
    await upsertCustomer(env,m,order.phone);
    const recent=await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE customer_telegram_id=? AND created_at>=datetime('now','-1 hour')").bind(chat).first();
    if(Number(recent?.n||0)>=10)return send(env,chat,`Слишком много заявок за короткое время. Позвоните диспетчеру: ${PHONE}`);
    try{
      await env.DB.prepare(`INSERT INTO orders(id,idempotency_key,customer_telegram_id,customer_name,phone,pickup_address,destination_address,payment_method,pickup_at,passenger_count,child_seat,comment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,key,chat,order.name,order.phone,order.from,order.to,clean(o.payment,100)||'Уточнить у диспетчера',clean(o.pickup_time,40)||null,Math.max(1,Math.min(4,Number(o.passengers)||1)),o.child_seat?1:0,clean(o.comment,500)).run();
      await env.DB.prepare("INSERT INTO order_events(order_id,new_status,actor) VALUES(?,'pending','customer')").bind(id).run();
    }catch(e){if(!String(e?.message).includes('UNIQUE'))throw e;const prior=await env.DB.prepare('SELECT id FROM orders WHERE idempotency_key=?').bind(key).first();if(prior)return send(env,chat,`Заявка ${prior.id.slice(0,8)} уже отправлена. Диспетчер свяжется с вами.`);throw e;}
  }
  const orderNumber=env.DB?id:id.slice(0,8);
  const rows=['🚕 НОВАЯ ЗАЯВКА — ТАКСИ «ВИКТОРИЯ»',`Заказ: ${orderNumber}`,...(env.DB?[]:['Состояние: pending']),`Имя: ${order.name}`,`Телефон: ${order.phone}`,`Откуда: ${order.from}`,`Куда: ${order.to}`,`Оплата: ${clean(o.payment,100)||'не указана'}`,`Время: ${clean(o.pickup_time,40)||clean(o.when,100)||'как можно скорее'}`,`Пассажиры: ${Math.max(1,Math.min(4,Number(o.passengers)||1))}`,`Детское кресло: ${o.child_seat?'да':'нет'}`,`Комментарий: ${clean(o.comment,500)||'—'}`].join('\n');
  if(env.DISPATCHER_CHAT_ID){
    await send(env,env.DISPATCHER_CHAT_ID,rows,env.DB?dispatcherButtons(id,'pending'):demoButtons(orderNumber,chat,'pending'));
    await send(env,chat,`✅ Заявка № ${orderNumber} отправлена диспетчеру.${env.DB?' Узнать статус: «Мой заказ» в меню.':' Диспетчер сообщит об изменениях здесь.'}`);
  }else await send(env,chat,`Диспетчер ещё не подключён к онлайн-заявкам. Позвоните ${PHONE}.`);
}

async function callback(c,env){
  const actor=String(c.from?.id||''),chat=String(c.message?.chat?.id||'');
  if(!env.DISPATCHER_CHAT_ID||chat!==String(env.DISPATCHER_CHAT_ID)||actor!==String(env.DISPATCHER_CHAT_ID))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Нет доступа'});
  if(!env.DB)return demoCallback(c,env);
  const [kind,id,action]=String(c.data||'').split(':');if(!env.DB||!id)return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Действие недоступно'});
  if(kind==='p'&&actor===String(env.DISPATCHER_CHAT_ID)){
    const filter=id,offset=Math.max(0,Number(action)||0);await dispatcherList(env,chat,`/dispatch ${filter} ${offset}`);return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказы обновлены'});
  }
  if(kind==='s'&&action==='assign'){
    const o=await env.DB.prepare('SELECT status FROM orders WHERE id=?').bind(id).first();if(!o||!['accepted','assigned'].includes(o.status))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Сначала примите заказ'});
    const cars=await env.DB.prepare('SELECT id,label FROM vehicles WHERE is_active=1 ORDER BY label').all();await tg(env,'editMessageReplyMarkup',{chat_id:chat,message_id:c.message.message_id,reply_markup:{inline_keyboard:(cars.results||[]).map(v=>[{text:v.label,callback_data:`v:${id}:${v.id}`}])}});return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Выберите автомобиль'});
  }
  if(kind==='v'){
    const current=await env.DB.prepare('SELECT status,customer_telegram_id FROM orders WHERE id=?').bind(id).first(),v=await env.DB.prepare('SELECT id,label FROM vehicles WHERE id=? AND is_active=1').bind(action).first();
    if(!current||!v||!['accepted','assigned'].includes(current.status))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказ или автомобиль уже изменился'});
    const prev=current.status,now=new Date().toISOString();let r;try{r=await env.DB.batch([env.DB.prepare("UPDATE orders SET status='assigned',vehicle_id=?,vehicle_label=?,updated_at=? WHERE id=? AND status=?").bind(v.id,v.label,now,id,prev),env.DB.prepare("INSERT INTO order_events(order_id,old_status,new_status,actor,note) VALUES(?,?,'assigned',?,'vehicle assigned')").bind(id,prev,actor)])}catch{return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Этот автомобиль уже назначен другому заказу'});}
    if(r[0]?.meta?.changes!==1)return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказ уже изменился'});
    await tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:`Назначен ${v.label}`});await send(env,current.customer_telegram_id,`Заказ ${id.slice(0,8)}: Машина назначена. Автомобиль: ${v.label}.`);await tg(env,'editMessageText',{chat_id:chat,message_id:c.message.message_id,text:c.message.text+`\n\n🚘 Назначен автомобиль: ${v.label}\nСтатус: ${LABELS.assigned}`,reply_markup:dispatcherButtons(id,'assigned')});return;
  }
  if(kind!=='s'||!NEXT[action])return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Действие недоступно'});
  const old=await env.DB.prepare('SELECT status,customer_telegram_id FROM orders WHERE id=?').bind(id).first();
  if(!old||!NEXT[old.status]?.includes(action))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Статус заказа уже изменился'});
  const r=await env.DB.batch([env.DB.prepare('UPDATE orders SET status=?,updated_at=? WHERE id=? AND status=?').bind(action,new Date().toISOString(),id,old.status),env.DB.prepare('INSERT INTO order_events(order_id,old_status,new_status,actor) VALUES(?,?,?,?)').bind(id,old.status,action,actor)]);
  if(r[0]?.meta?.changes!==1)return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказ уже обновлён'});
  await tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:LABELS[action]});
  await tg(env,'editMessageText',{chat_id:chat,message_id:c.message.message_id,text:c.message.text+`\n\nСтатус: ${LABELS[action]}`,reply_markup:dispatcherButtons(id,action)});
  await send(env,old.customer_telegram_id,`Заказ ${id.slice(0,8)}: ${LABELS[action]}.`);
}
function dispatcherButtons(id,status){if(status==='pending')return{inline_keyboard:[[{text:'✅ Принять',callback_data:`s:${id}:accepted`},{text:'❌ Отменить',callback_data:`s:${id}:cancelled`}]]};if(status==='accepted')return{inline_keyboard:[[{text:'🚘 Назначить машину',callback_data:`s:${id}:assign`},{text:'❌ Отменить',callback_data:`s:${id}:cancelled`}]]};if(status==='assigned')return{inline_keyboard:[[{text:'🚗 Машина выехала',callback_data:`s:${id}:en_route`},{text:'❌ Отменить',callback_data:`s:${id}:cancelled`}]]};if(status==='en_route')return{inline_keyboard:[[{text:'🏁 Завершить поездку',callback_data:`s:${id}:completed`},{text:'❌ Отменить',callback_data:`s:${id}:cancelled`}]]};return{inline_keyboard:[]};}
function demoButtons(id,customer,status){const b=(action,text)=>({text,callback_data:`d:${id}:${customer}:${action}`});if(status==='pending')return{inline_keyboard:[[b('accepted','✅ Принять'),b('cancelled','❌ Отменить')]]};if(status==='accepted')return{inline_keyboard:[[b('assign','🚘 Назначить машину'),b('cancelled','❌ Отменить')]]};if(status==='assigned')return{inline_keyboard:[[b('en_route','🚗 Машина выехала'),b('cancelled','❌ Отменить')]]};if(status==='en_route')return{inline_keyboard:[[b('completed','🏁 Завершить поездку'),b('cancelled','❌ Отменить')]]};return{inline_keyboard:[]};}
async function demoCallback(c,env){
  const [kind,id,customer,action]=String(c.data||'').split(':');if(!['d','v'].includes(kind)||!id||!/^\d{1,15}$/.test(customer||''))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Действие недоступно'});
  const msg=c.message,match=String(msg.text||'').match(/Состояние: (pending|accepted|assigned|en_route|completed|cancelled)/);if(!match)return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Состояние заказа не найдено'});
  const current=match[1];
  if(action==='assign'&&['accepted','assigned'].includes(current)){
    const cars=[['granta','LADA Granta'],['vesta','LADA Vesta'],['logan','Renault Logan'],['rio','Kia Rio'],['solaris','Hyundai Solaris']];
    await tg(env,'editMessageReplyMarkup',{chat_id:msg.chat.id,message_id:msg.message_id,reply_markup:{inline_keyboard:cars.map(([key,label])=>[{text:label,callback_data:`v:${id}:${customer}:${key}`}])}});return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Выберите автомобиль'});
  }
  let next=action,carLabel='';
  if(kind==='v'){
    const model={granta:'LADA Granta',vesta:'LADA Vesta',logan:'Renault Logan',rio:'Kia Rio',solaris:'Hyundai Solaris'};carLabel=model[action]||'';if(!carLabel||!['accepted','assigned'].includes(current))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Заказ или автомобиль уже изменился'});next='assigned';
  }else if(!NEXT[current]?.includes(action))return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:'Статус заказа уже изменился'});
  const oldLabel=match[0],newText=String(msg.text).replace(oldLabel,`Состояние: ${next}`)+(carLabel?`\nАвтомобиль: ${carLabel}`:'');
  await tg(env,'editMessageText',{chat_id:msg.chat.id,message_id:msg.message_id,text:newText,reply_markup:demoButtons(id,customer,next)});
  await send(env,customer,`Заказ № ${id}: ${LABELS[next]}${carLabel?`. Автомобиль: ${carLabel}.`:'.'}`);
  return tg(env,'answerCallbackQuery',{callback_query_id:c.id,text:LABELS[next]});
}

async function dispatcherList(env,chat,command){
  if(!env.DB)return send(env,chat,'D1 не подключена. Диспетчерский список пока недоступен.');
  const parts=command.trim().split(/\s+/),searchMode=parts[0]==='/find',filter=searchMode?'':(parts[1]||'pending'),offset=searchMode?0:Math.min(500,Math.max(0,Number(parts[2])||0)),term=searchMode?parts.slice(1).join(' ').slice(0,60):'';
  const where=searchMode?'(id LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR pickup_address LIKE ? OR destination_address LIKE ?)':"(?='all' OR (?='active' AND status IN ('pending','accepted','assigned','en_route')) OR status=?)";
  const args=searchMode?Array(5).fill(`%${term}%`):[filter,filter,filter];
  const q=await env.DB.prepare(`SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT 5 OFFSET ?`).bind(...args,offset).all();
  const title=searchMode?`Поиск: ${term}`:`${({pending:'Новые',active:'Активные',completed:'Завершённые',cancelled:'Отменённые',all:'Все'})[filter]||'Новые'} заказы`;
  if(!q.results?.length)return send(env,chat,`${title}: заказов нет.`);
  for(const o of q.results){const text=`🚕 Заказ № ${o.id}\nКлиент: ${o.customer_name}\nТелефон: ${o.phone}\nОткуда: ${o.pickup_address}\nКуда: ${o.destination_address}\nВремя: ${o.pickup_at||'как можно скорее'}\nОплата: ${o.payment_method}\nПассажиров: ${o.passenger_count} · Детское кресло: ${o.child_seat?'да':'нет'}\nКомментарий: ${o.comment||'—'}\nСоздан: ${o.created_at}\nСтатус: ${LABELS[o.status]}${o.vehicle_label?`\nАвтомобиль: ${o.vehicle_label}`:''}`;await send(env,chat,text,dispatcherButtons(o.id,o.status));}
  const nav=[];if(!searchMode){if(offset>0)nav.push({text:'← Назад',callback_data:`p:${filter}:${Math.max(0,offset-5)}`});if(q.results.length===5)nav.push({text:'Ещё →',callback_data:`p:${filter}:${offset+5}`});}if(nav.length)await send(env,chat,title,{inline_keyboard:[nav]});
}

async function myOrders(env,chat,history){
  if(!env.DB)return send(env,chat,`История заказов пока недоступна. Телефон диспетчера: ${PHONE}`);
  const q=history?await env.DB.prepare('SELECT * FROM orders WHERE customer_telegram_id=? ORDER BY created_at DESC LIMIT 10').bind(chat).all():await env.DB.prepare("SELECT * FROM orders WHERE customer_telegram_id=? AND status IN ('pending','accepted','assigned','en_route') ORDER BY created_at DESC LIMIT 5").bind(chat).all();
  if(!q.results?.length)return send(env,chat,history?'Заказов пока нет.':'Активных заказов нет.');
  for(const o of q.results)await send(env,chat,`Заказ № ${o.id} · ${LABELS[o.status]}\n${o.pickup_address} → ${o.destination_address}\n${o.vehicle_label?`Автомобиль: ${o.vehicle_label}\n`:''}Создан: ${o.created_at}`);
}
async function upsertCustomer(env,m,phone=null){if(!env.DB)return;await env.DB.prepare(`INSERT INTO customers(telegram_id,first_name,username,phone) VALUES(?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET first_name=excluded.first_name,username=excluded.username,phone=COALESCE(excluded.phone,customers.phone),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`).bind(String(m.from.id),String(m.from.first_name||'').slice(0,64),String(m.from.username||'').slice(0,64)||null,phone).run();}
async function menu(env,chat,text){return send(env,chat,text,{keyboard:[[{text:'🚕 Заказать такси',web_app:{url:env.MINI_APP_URL}}],[{text:'📍 Мой заказ'},{text:'🧾 История заказов'}],[{text:'☎️ Диспетчер'},{text:'❔ Помощь'}],[{text:'ℹ️ О службе'}]],resize_keyboard:true,is_persistent:true});}
async function send(env,chat,text,reply_markup){return tg(env,'sendMessage',{chat_id:chat,text,...(reply_markup?{reply_markup}:{})});}
async function tg(env,method,body){const r=await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)console.error('telegram_api_error',method,r.status);return r;}
