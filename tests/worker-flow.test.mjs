import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

const source=readFileSync(new URL('../worker.js',import.meta.url),'utf8');
const {default:worker}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));

class D1Mock{
  constructor(){this.db=new DatabaseSync(':memory:');this.db.exec(readFileSync(new URL('../migrations/0001_orders.sql',import.meta.url),'utf8'));}
  prepare(sql){const db=this.db;let args=[];const q={bind(...v){args=v;return q},run(){const r=db.prepare(sql).run(...args);return{meta:{changes:Number(r.changes)}}},first(){return db.prepare(sql).get(...args)||null},all(){return{results:db.prepare(sql).all(...args)}}};return q;}
  batch(items){this.db.exec('BEGIN');try{const results=items.map(q=>q.run());this.db.exec('COMMIT');return results}catch(e){this.db.exec('ROLLBACK');throw e}}
}

test('webhook stores one order, enforces dispatcher flow, notifies on real status changes',async()=>{
  const originalFetch=globalThis.fetch,telegram=[];globalThis.fetch=async(url,init)=>{telegram.push({url,body:JSON.parse(init.body)});return new Response(JSON.stringify({ok:true,result:{message_id:55}}),{status:200,headers:{'content-type':'application/json'}})};
  const DB=new D1Mock(),env={DB,BOT_TOKEN:'test-token',WEBHOOK_SECRET:'hook-secret',DISPATCHER_CHAT_ID:'918558446',MINI_APP_URL:'https://example.test'};
  const call=async(update)=>worker.fetch(new Request('https://worker.test/telegram-webhook',{method:'POST',headers:{'content-type':'application/json','X-Telegram-Bot-Api-Secret-Token':'hook-secret'},body:JSON.stringify(update)}),env);
  const orderData={name:'Тест',phone:'+7 (920) 602-70-70',from:'Ленина, 10',to:'Шоссе, 2',when:'Как можно скорее',payment:'Наличными',passengers:'2',child_seat:'Да',comment:'test-only'};
  try{
    assert.equal((await worker.fetch(new Request('https://worker.test/telegram-webhook',{method:'POST',body:'{}'}),env)).status,403);
    const update={update_id:100,message:{chat:{id:12345},from:{id:12345,first_name:'Test'},web_app_data:{data:JSON.stringify(orderData)}}};
    assert.equal((await call(update)).status,200);assert.equal((await call(update)).status,200);
    assert.equal(DB.prepare('SELECT COUNT(*) AS n FROM orders').first().n,1);
    const order=DB.prepare('SELECT * FROM orders').first();assert.equal(order.status,'pending');
    assert.ok(telegram.some(x=>x.body.chat_id==='918558446'&&x.body.reply_markup.inline_keyboard[0][0].text.includes('Принять')));
    const callback=async(id,data)=>call({update_id:id,callback_query:{id:String(id),from:{id:918558446},data,message:{chat:{id:918558446},message_id:55,text:'Заказ'}}});
    await callback(101,`s:${order.id}:accepted`);assert.equal(DB.prepare('SELECT status FROM orders WHERE id=?').bind(order.id).first().status,'accepted');
    await callback(102,`s:${order.id}:assign`);const chooser=telegram.findLast(x=>x.url.endsWith('/editMessageReplyMarkup'));assert.equal(chooser.body.reply_markup.inline_keyboard.length,5);
    await callback(103,`v:${order.id}:vesta`);assert.equal(DB.prepare('SELECT vehicle_label FROM orders WHERE id=?').bind(order.id).first().vehicle_label,'LADA Vesta');
    await callback(104,`s:${order.id}:en_route`);await callback(105,`s:${order.id}:completed`);
    assert.equal(DB.prepare('SELECT status FROM orders WHERE id=?').bind(order.id).first().status,'completed');
    assert.equal(DB.prepare('SELECT COUNT(*) AS n FROM order_events WHERE order_id=?').bind(order.id).first().n,5);
    const status=await worker.fetch(new Request(`https://worker.test/api/orders/${order.id}`,{headers:{Origin:'https://squatik.github.io'}}),env);assert.equal(status.status,200);assert.equal((await status.json()).status,'completed');
    const admin=await worker.fetch(new Request('https://worker.test/api/orders',{headers:{Origin:'https://squatik.github.io'}}),env);assert.equal(admin.status,401);
    const foreign=await worker.fetch(new Request(`https://worker.test/api/orders/${order.id}`,{headers:{Origin:'https://evil.test'}}),env);assert.equal(foreign.headers.get('Access-Control-Allow-Origin'),'null');
  }finally{globalThis.fetch=originalFetch;DB.db.close()}
});

test('no-storage test mode lets dispatcher process a Telegram message card',async()=>{
  const originalFetch=globalThis.fetch,telegram=[];globalThis.fetch=async(url,init)=>{telegram.push({url,body:JSON.parse(init.body)});return new Response('{"ok":true}',{status:200})};
  const env={BOT_TOKEN:'test-token',WEBHOOK_SECRET:'hook-secret',DISPATCHER_CHAT_ID:'918558446',MINI_APP_URL:'https://example.test'};
  const call=async(update)=>worker.fetch(new Request('https://worker.test/telegram-webhook',{method:'POST',headers:{'content-type':'application/json','X-Telegram-Bot-Api-Secret-Token':'hook-secret'},body:JSON.stringify(update)}),env);
  const customer='12345';
  try{
    await call({update_id:200,message:{chat:{id:customer},from:{id:customer,first_name:'Test'},web_app_data:{data:JSON.stringify({name:'Test',phone:'+7 (920) 602-70-70',from:'A',to:'B'})}}});
    const sent=telegram.find(x=>x.body.chat_id==='918558446'&&x.body.reply_markup?.inline_keyboard);assert.ok(sent);assert.match(sent.body.text,/Состояние: pending/);
    const id=sent.body.text.match(/Заказ: (\w+)/)[1];
    const cb=async(n,data)=>call({update_id:n,callback_query:{id:String(n),from:{id:918558446},data,message:{chat:{id:918558446},message_id:1,text:telegram.findLast(x=>x.url.endsWith('/editMessageText'))?.body.text||sent.body.text}}});
    await cb(201,`d:${id}:${customer}:accepted`);const accept=telegram.findLast(x=>x.url.endsWith('/editMessageText'));assert.ok(accept,JSON.stringify(telegram));assert.match(accept.body.text,/Состояние: accepted/);
    await cb(202,`d:${id}:${customer}:assign`);assert.equal(telegram.findLast(x=>x.url.endsWith('/editMessageReplyMarkup')).body.reply_markup.inline_keyboard.length,5);
    await cb(203,`v:${id}:${customer}:vesta`);const assigned=telegram.findLast(x=>x.url.endsWith('/editMessageText'));assert.ok(assigned,JSON.stringify(telegram));assert.match(assigned.body.text,/LADA Vesta/,JSON.stringify(telegram));assert.match(assigned.body.text,/Состояние: assigned/);
    await cb(204,`d:${id}:${customer}:en_route`);await cb(205,`d:${id}:${customer}:completed`);assert.match(telegram.findLast(x=>x.url.endsWith('/editMessageText')).body.text,/Состояние: completed/);
    const api=await worker.fetch(new Request('https://worker.test/api/orders'),env);assert.equal(api.status,503);
  }finally{globalThis.fetch=originalFetch}
});
