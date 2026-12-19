import {Bot, InputFile} from 'grammy';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
const dir=process.env.DATA_DIR||'./data'; mkdirSync(dir,{recursive:true});
if(!process.env.BOT_TOKEN) throw Error('Set BOT_TOKEN');
const db=new DatabaseSync(dir+'/cash.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS settings(chat TEXT PRIMARY KEY, rate INTEGER DEFAULT 500, base INTEGER DEFAULT 75000, keyword TEXT DEFAULT 'продано', currency TEXT DEFAULT 'грн', zone TEXT DEFAULT 'Europe/Kyiv');
CREATE TABLE IF NOT EXISTS sales(id INTEGER PRIMARY KEY, chat TEXT, uid TEXT, name TEXT, amount INTEGER, commission INTEGER, day TEXT, msg INTEGER, canceled INTEGER DEFAULT 0, UNIQUE(chat,msg));`);
const bot=new Bot(process.env.BOT_TOKEN);
const money=n=>(n/100).toFixed(2);
const chat=c=>String(c.chat.id);
function cfg(c){db.prepare('INSERT OR IGNORE INTO settings(chat) VALUES(?)').run(chat(c));return db.prepare('SELECT * FROM settings WHERE chat=?').get(chat(c))}
function day(s){return new Intl.DateTimeFormat('sv-SE',{timeZone:s.zone}).format(new Date())}
async function admin(c){if(c.chat.type==='private')return true;const m=await c.api.getChatMember(c.chat.id,c.from.id);return ['administrator','creator'].includes(m.status)}
const help='CashPilot | Учёт продаж\nПродано: 1500\n/sale 1500 — продажа\n/today — мои продажи\n/report — отчёт группы (админ)\n/settings — настройки\n/rate 5 — процент\n/base 750 — ставка\n/keyword продано — ключевое слово\n/currency грн — валюта\n/zone Europe/Kyiv — часовой пояс\n/undo 123 — отмена операции\n/export — CSV (админ)';
bot.command(['start','help'],c=>c.reply(help));
bot.command('settings',c=>{const s=cfg(c);return c.reply('Процент: '+s.rate/100+'%\nСтавка: '+money(s.base)+' '+s.currency+'\nКлюч: '+s.keyword+'\nЗона: '+s.zone)});
for(const [cmd,col] of Object.entries({rate:'rate',base:'base',keyword:'keyword',currency:'currency',zone:'zone'})){bot.command(cmd,async c=>{if(!await admin(c))return c.reply('Только администратор');cfg(c);let v=c.match.trim();if(!v||v.length>80)return c.reply('Укажите значение');if(['rate','base'].includes(cmd)){v=Number(v.replace(',','.'));if(!Number.isFinite(v)||v<0||v>(cmd==='rate'?100:1000000))return c.reply('Некорректное значение');v=Math.round(v*100)}if(cmd==='zone'){try{new Intl.DateTimeFormat('ru',{timeZone:v})}catch{return c.reply('Некорректный часовой пояс')}}db.prepare('UPDATE settings SET '+col+'=? WHERE chat=?').run(v,chat(c));return c.reply('Настройка сохранена')})}
async function sale(c,raw){const s=cfg(c);if(!/^\d+(?:[.,]\d{1,2})?$/.test(raw))return c.reply('Формат: Продано: 1500');const amount=Math.round(Number(raw.replace(',','.'))*100);if(amount<=0||amount>100000000)return c.reply('Некорректная сумма');const commission=Math.round(amount*s.rate/10000);const r=db.prepare('INSERT OR IGNORE INTO sales(chat,uid,name,amount,commission,day,msg) VALUES(?,?,?,?,?,?,?)').run(chat(c),String(c.from.id),c.from.first_name,amount,commission,day(s),c.message.message_id);if(!r.changes)return;return c.reply('Продажа №'+r.lastInsertRowid+' записана: '+money(amount)+' '+s.currency+'\nКомиссия: '+money(commission))}
bot.command('sale',c=>sale(c,c.match.trim()));
bot.command('today',c=>{const s=cfg(c);const r=db.prepare('SELECT COALESCE(SUM(amount),0) a, COALESCE(SUM(commission),0) b, COUNT(*) n FROM sales WHERE chat=? AND uid=? AND day=? AND canceled=0').get(chat(c),String(c.from.id),day(s));return c.reply('Продаж: '+r.n+'\nВыручка: '+money(r.a)+'\nКомиссия: '+money(r.b)+'\nРасчёт со ставкой: '+money(r.b+s.base)+' '+s.currency)});
bot.command('report',async c=>{if(!await admin(c))return;const s=cfg(c);const rows=db.prepare('SELECT uid,MAX(name) name,SUM(amount) a,SUM(commission) b FROM sales WHERE chat=? AND day=? AND canceled=0 GROUP BY uid').all(chat(c),day(s));return c.reply(rows.map(r=>r.name+': '+money(r.a)+' / комиссия '+money(r.b)).join('\n').slice(0,3900)||'Продаж нет')});
bot.command('undo',async c=>{if(!await admin(c))return c.reply('Только администратор');const id=Number(c.match);if(!Number.isSafeInteger(id))return;const r=db.prepare('UPDATE sales SET canceled=1 WHERE chat=? AND id=? AND canceled=0').run(chat(c),id);return c.reply(r.changes?'Операция отменена':'Операция не найдена')});
bot.command('export',async c=>{if(!await admin(c))return;const rows=db.prepare('SELECT id,uid,day,amount,commission,canceled FROM sales WHERE chat=? ORDER BY id').all(chat(c));const csv='id;user;date;amount;commission;canceled\n'+rows.map(r=>[r.id,r.uid,r.day,money(r.amount),money(r.commission),r.canceled].join(';')).join('\n');return c.replyWithDocument(new InputFile(Buffer.from('\uFEFF'+csv),'sales.csv'))});
bot.on('message:text',c=>{const s=cfg(c);const t=c.message.text.trim();const i=t.indexOf(':');if(i>0&&t.slice(0,i).trim().toLowerCase()===s.keyword.toLowerCase())return sale(c,t.slice(i+1).trim())});
bot.catch(e=>console.error('Bot error',e.error?.message));bot.start();