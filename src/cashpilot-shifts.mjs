import {DatabaseSync} from 'node:sqlite';
export function migrate(db){
 db.exec('BEGIN IMMEDIATE');
 try {
 db.exec(`CREATE TABLE IF NOT EXISTS shifts(id INTEGER PRIMARY KEY,chat_id TEXT NOT NULL,user_id TEXT NOT NULL,employee TEXT NOT NULL,opened_at INTEGER NOT NULL,closed_at INTEGER,rate INTEGER NOT NULL,percent REAL NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS one_open_shift ON shifts(chat_id) WHERE closed_at IS NULL;`);
 if(!db.prepare('PRAGMA table_info(transactions)').all().some(c=>c.name==='shift_id')) db.exec('ALTER TABLE transactions ADD COLUMN shift_id INTEGER REFERENCES shifts(id)');
 db.exec(`DROP INDEX IF EXISTS unique_active_sale; CREATE UNIQUE INDEX IF NOT EXISTS legacy_sale_number ON transactions(chat_id,sale_date,sale_number) WHERE canceled=0 AND shift_id IS NULL; CREATE UNIQUE INDEX IF NOT EXISTS shift_sale_number ON transactions(shift_id,sale_number) WHERE canceled=0 AND shift_id IS NOT NULL; COMMIT;`);
 }catch(e){db.exec('ROLLBACK');throw e;}
}
export function installShifts(bot,db,InlineKeyboard,rate,percent){
 const active=ctx=>db.prepare('SELECT * FROM shifts WHERE chat_id=? AND closed_at IS NULL').get(String(ctx.chat.id));
 const own=(ctx,s)=>s.user_id===String(ctx.from.id);
 const money=n=>(n/100).toFixed(2)+' грн';
 const time=n=>new Intl.DateTimeFormat('uk-UA',{timeZone:'Europe/Kyiv',dateStyle:'short',timeStyle:'short'}).format(n);
 const stats=id=>db.prepare(`SELECT COUNT(*) count,COALESCE(MAX(sale_number),0) last_number,COALESCE(SUM(amount),0) total,COALESCE(SUM(commission),0) commission,COUNT(CASE WHEN payment='cash' THEN 1 END) cash_count,COUNT(CASE WHEN payment='card' THEN 1 END) card_count,COALESCE(SUM(CASE WHEN payment='cash' THEN amount ELSE 0 END),0) cash,COALESCE(SUM(CASE WHEN payment='card' THEN amount ELSE 0 END),0) card FROM transactions WHERE shift_id=? AND chat_id=(SELECT chat_id FROM shifts WHERE id=transactions.shift_id) AND canceled=0`).get(id);
 const report=(s,privateChat=false)=>{const a=stats(s.id);return `📋 ЗМІНА №${s.id}\n👤 ${s.employee}\nПочаток: ${time(s.opened_at)}\n${s.closed_at?'Завершення: '+time(s.closed_at)+'\n':''}🧾 Продажів: ${a.count}\n\u{1F4B5} \u0412\u0441\u044C\u043E\u0433\u043E \u0433\u043E\u0442\u0456\u0432\u043A\u043E\u044E: ${money(a.cash)} · ${a.cash_count} оплат\n\u{1F4B3} \u0412\u0441\u044C\u043E\u0433\u043E \u043A\u0430\u0440\u0442\u043A\u043E\u044E: ${money(a.card)} · ${a.card_count} оплат\n\u{1F4B0} \u0417\u0430\u0433\u0430\u043B\u044C\u043D\u0430 \u0441\u0443\u043C\u0430: ${money(a.total)}${privateChat?`\n📈 Комісія: ${money(a.commission)}\nСтавка: ${money(s.rate)}\nДо виплати: ${money(s.rate+a.commission)}`:""}`;};
 const pending=new Map();
 const key=ctx=>`${ctx.chat.id}:${ctx.from.id}`;
 const askName=async(ctx,mode,shiftId=null)=>{
  const msg=await ctx.reply(mode==='open'?'Вкажіть ім’я працівника на зміні (відповіддю на це повідомлення):':'Вкажіть нове ім’я працівника:',{reply_markup:{force_reply:true,selective:true},...(ctx.msg?{reply_parameters:{message_id:ctx.msg.message_id}}:{})});
  pending.set(key(ctx),{mode,shiftId,messageId:msg.message_id,expires:Date.now()+600000});
 };
 const open=async ctx=>{if(active(ctx))return ctx.reply('⚠️ У цьому чаті вже є активна зміна.');return askName(ctx,'open');};
 const rename=async ctx=>{const s=active(ctx);if(!s||!own(ctx,s))return ctx.reply('Лише власник активної зміни може змінити ім’я.');return askName(ctx,'rename',s.id);};
 // Register before the pending-name text handler so this command isn't treated as a name.
 const lastShiftReport=async ctx=>{
  const unavailable='Немає доступної закритої зміни.';
  if(!ctx.from || ctx.senderChat || !['private','group','supergroup'].includes(ctx.chat.type)) return ctx.reply(unavailable);
  const chatId=String(ctx.chat.id);
  const s=db.prepare(`SELECT id,user_id,opened_at,closed_at FROM shifts
    WHERE chat_id=? AND closed_at IS NOT NULL ORDER BY closed_at DESC,id DESC LIMIT 1`).get(chatId);
  if(!s || !own(ctx,s)) return ctx.reply(unavailable);

  const a=stats(s.id);
  const summary=[
   `📋 ОСТАННЯ ЗАКРИТА ЗМІНА №${s.id}`,
   `Початок: ${time(s.opened_at)}`,
   `Завершення: ${time(s.closed_at)}`,
   `Продажів: ${a.count}`,
   `Готівка: ${money(a.cash)} · ${a.cash_count} оплат`,
   `Картка: ${money(a.card)} · ${a.card_count} оплат`,
   `Загальна сума: ${money(a.total)}`,
  ].join('\n');

  if(ctx.chat.type==='private') return ctx.reply(summary);
  try {
   await ctx.api.sendMessage(ctx.from.id,summary);
  } catch {
   return ctx.reply('Не вдалося надіслати звіт приватно. Відкрийте особистий чат із ботом, натисніть /start і повторіть команду в групі.');
  }
  return ctx.reply('Звіт надіслано в особистий чат.');
 };
 bot.command('lastshift',lastShiftReport);
 bot.callbackQuery('report:lastshift',async ctx=>{await ctx.answerCallbackQuery();return lastShiftReport(ctx);});
 bot.command('shiftname',rename);
 bot.callbackQuery('shift:rename',async ctx=>{await ctx.answerCallbackQuery();await rename(ctx);});
 bot.command('cancelname',ctx=>{pending.delete(key(ctx));return ctx.reply('Введення імені скасовано.');});
 bot.on('message:text',async(ctx,next)=>{
  const k=key(ctx), p=pending.get(k);
  if(!p)return next();
  if(p.expires<Date.now()){pending.delete(k);return next();}
  if(ctx.message.reply_to_message && ctx.message.reply_to_message.message_id!==p.messageId)return next();
  const employee=ctx.message.text.trim().replace(/\s+/g,' ');
  if(!/^[\p{L}][\p{L}\p{M} .’'ʼ-]{0,59}$/u.test(employee))return ctx.reply('Некоректне ім’я. Натисніть кнопку зміни або відкриття зміни повторно.');
  pending.delete(k);
  const s=active(ctx);
  if(p.mode==='open'){
   if(s)return ctx.reply('У цьому чаті вже є активна зміна.');
   const r=db.prepare('INSERT INTO shifts(chat_id,user_id,employee,opened_at,rate,percent) VALUES(?,?,?,?,?,?)').run(String(ctx.chat.id),String(ctx.from.id),employee,Date.now(),Math.round(rate*100),percent);
   return ctx.reply('🟢 ЗМІНУ ВІДКРИТО\n'+report(db.prepare('SELECT * FROM shifts WHERE id=?').get(r.lastInsertRowid),ctx.chat.type==="private"));
  }
  if(!s||s.id!==p.shiftId||!own(ctx,s))return ctx.reply('Зміна вже недоступна.');
  db.exec('BEGIN IMMEDIATE');
  try{db.prepare('UPDATE shifts SET employee=? WHERE id=?').run(employee,s.id);db.prepare('UPDATE transactions SET employee=? WHERE shift_id=?').run(employee,s.id);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
  return ctx.reply('✅ Ім’я працівника змінено\n'+report({...s,employee},ctx.chat.type==="private"));
 });
 const close=async ctx=>{const s=active(ctx);if(!s||!own(ctx,s))return ctx.reply('Ви можете закрити лише власну активну зміну.');return ctx.reply('Закрити зміну?',{reply_markup:new InlineKeyboard().text('Так, закрити',`shift:confirm:${s.id}`).text('Скасувати','shift:cancel')});};
 const current=ctx=>{const s=active(ctx);return ctx.reply(s?report(s,ctx.chat.type==="private"):'Активної зміни немає.');};
 bot.command('shiftopen',open);bot.command('shiftclose',close);bot.command('shift',current);
 for(const [key,fn] of [['open',open],['close',close],['current',current]])bot.callbackQuery('shift:'+key,async ctx=>{await ctx.answerCallbackQuery();await fn(ctx);});
 bot.callbackQuery('shift:cancel',ctx=>ctx.answerCallbackQuery('Скасовано'));
 bot.callbackQuery(/^shift:confirm:(\d+)$/,async ctx=>{await ctx.answerCallbackQuery();const s=active(ctx);if(!s||!own(ctx,s)||String(s.id)!==ctx.match[1])return ctx.reply('Зміна вже недоступна.');db.prepare('UPDATE shifts SET closed_at=? WHERE id=? AND closed_at IS NULL').run(Date.now(),s.id);await ctx.reply('🔴 ЗМІНУ ЗАКРИТО\n'+report(db.prepare('SELECT * FROM shifts WHERE id=?').get(s.id),ctx.chat.type==="private"));});
 const isAdmin=async ctx=>{
  if(ctx.chat.type==='private') return true;
  const member=await ctx.api.getChatMember(ctx.chat.id,ctx.from.id);
  return ['administrator','creator'].includes(member.status);
 };
 const snapshot=id=>db.prepare('SELECT COUNT(*) n, COALESCE(MAX(id),0) last FROM transactions WHERE shift_id=? AND chat_id=(SELECT chat_id FROM shifts WHERE id=transactions.shift_id) AND canceled=0').get(id);
 const latest=id=>db.prepare('SELECT * FROM transactions WHERE shift_id=? AND chat_id=(SELECT chat_id FROM shifts WHERE id=transactions.shift_id) AND canceled=0 ORDER BY id DESC LIMIT 1').get(id);
 const requestVoid=async(ctx,mode)=>{
  const s=active(ctx);
  if(!s)return ctx.reply('Активної зміни немає.');
  if(mode==='all' ? !(await isAdmin(ctx)) : !own(ctx,s))return ctx.reply('Недостатньо прав для анулювання.');
  const a=snapshot(s.id), last=latest(s.id);
  if(!last)return ctx.reply('Немає продажів для анулювання.');
  const prompt=mode==='last'?`⚠️ Анулювати продаж №${last.sale_number} на ${money(last.amount)}?`:`⚠️ Анулювати всі ${a.n} продажів поточної зміни на ${money(stats(s.id).total)}?`;
  return ctx.reply(prompt,{reply_markup:new InlineKeyboard().text('Так, анулювати',`v:${mode}:${s.id}:${a.last}:${a.n}`).text('Скасувати','v:cancel')});
 };
 bot.command('undolast',ctx=>requestVoid(ctx,'last'));
 bot.command('undoall',ctx=>requestVoid(ctx,'all'));
 for(const mode of ['last','all'])bot.callbackQuery('void:'+mode,async ctx=>{await ctx.answerCallbackQuery();await requestVoid(ctx,mode);});
 bot.callbackQuery('v:cancel',async ctx=>{await ctx.answerCallbackQuery('Скасовано');await ctx.editMessageReplyMarkup({reply_markup:new InlineKeyboard()}).catch(()=>{});});
 bot.callbackQuery(/^v:(last|all):(\d+):(\d+):(\d+)$/,async ctx=>{
  await ctx.answerCallbackQuery();
  const [,mode,id,last,n]=ctx.match;
  const s=active(ctx);
  if(!s||String(s.id)!==id)return ctx.reply('Зміна вже недоступна.');
  if(mode==='all' ? !(await isAdmin(ctx)) : !own(ctx,s))return ctx.reply('Недостатньо прав для анулювання.');
  db.exec('BEGIN IMMEDIATE');
  let changed=0;
  try {
   const current=active(ctx), a=snapshot(s.id);
   if(current?.id===s.id && String(a.last)===last && String(a.n)===n){
    const filter = ' WHERE shift_id=? AND chat_id=? AND canceled=0'+(mode==='last'?' AND id=?':'');
    const args = mode==='last'?[s.id,String(ctx.chat.id),Number(last)]:[s.id,String(ctx.chat.id)];
    const logged = db.prepare('INSERT INTO sale_void_log (transaction_id, changed_by, changed_at) SELECT id, ?, ? FROM transactions'+filter).run(String(ctx.from.id),Date.now(),...args).changes;
    changed=db.prepare('UPDATE transactions SET canceled=1'+filter).run(...args).changes;
    if (logged !== changed) throw new Error('Sale void audit mismatch');
   }
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  if(!changed)return ctx.reply('Продажі змінилися. Створіть новий запит на анулювання.');
  await ctx.editMessageReplyMarkup({reply_markup:new InlineKeyboard()}).catch(()=>{});
  await ctx.reply(`✅ Анульовано продажів: ${changed}\nНаступний номер: ${stats(s.id).last_number+1}\n\n${report(s,ctx.chat.type==="private")}`);
 });
 return {active,own,stats,requestVoid};
}
