import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

test('D1 schema creates five real demo fleet models and protects active assignments',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_orders.sql',import.meta.url),'utf8'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vehicles').get().n,5);
  db.prepare('INSERT INTO customers(telegram_id) VALUES(?)').run('918558446');
  const insert=db.prepare('INSERT INTO orders(id,idempotency_key,customer_telegram_id,customer_name,phone,pickup_address,destination_address) VALUES(?,?,?,?,?,?,?)');
  insert.run('00000000-0000-4000-8000-000000000001','k1','918558446','Test','+79206027070','A','B');
  db.prepare("UPDATE orders SET status='assigned',vehicle_id='granta' WHERE id=?").run('00000000-0000-4000-8000-000000000001');
  assert.throws(()=>db.prepare("INSERT INTO orders(id,idempotency_key,customer_telegram_id,customer_name,phone,pickup_address,destination_address,status,vehicle_id) VALUES(?,?,?,?,?,?,?,'assigned','granta')").run('00000000-0000-4000-8000-000000000002','k2','918558446','Test','+79206027070','A','B'));
  db.close();
});

test('inline page scripts parse',()=>{
  for(const name of ['index.html','dispatcher.html']){
    const html=readFileSync(new URL('../'+name,import.meta.url),'utf8');
    for(const [,script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g))assert.doesNotThrow(()=>new Function(script),name+' inline script');
  }
});
