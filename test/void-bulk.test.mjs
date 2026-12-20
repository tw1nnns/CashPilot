import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrate, installShifts } from "../src/cashpilot-shifts.mjs";
import { installSaleVoid } from "../src/sale-void.mjs";

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`CREATE TABLE transactions(id INTEGER PRIMARY KEY, chat_id TEXT, user_id TEXT,
      employee TEXT, sale_number INTEGER, amount INTEGER, payment TEXT, commission INTEGER,
      sale_date TEXT, canceled INTEGER DEFAULT 0);
      CREATE TABLE sale_receipts(transaction_id INTEGER, chat_id TEXT, message_id INTEGER,
      PRIMARY KEY(chat_id,message_id));`);
    migrate(db);
    db.exec(`INSERT INTO shifts VALUES
      (1,'-100','1','A',1,NULL,75000,5),(2,'-200','2','B',1,NULL,75000,5),
      (3,'-100','1','A',1,2,75000,5);
      INSERT INTO transactions VALUES
      (1,'-100','1','A',1,10000,'cash',500,'2026-12-20',0,1),
      (2,'-100','1','A',2,20000,'card',1000,'2026-12-20',0,1),
      (3,'-200','2','B',1,30000,'cash',1500,'2026-12-20',0,2),
      (4,'-100','1','A',1,40000,'cash',2000,'2026-12-20',0,3);`);
    const commands = new Map(), callbacks = new Map();
    const bot = {command:(k,f)=>commands.set(k,f),callbackQuery:(k,f)=>callbacks.set(k,f),on(){}};
    class Keyboard {
        constructor(){this.buttons=[]}
        text(label,data){this.buttons.push({label,data});return this}
        row(){return this}
    }
    const shifts = installShifts(bot,db,Keyboard,750,5);
    installSaleVoid(bot,db,Keyboard,shifts);
    const callback = [...callbacks].find(([r])=>r instanceof RegExp && r.test("v:last:1:2:2"));
    function ctx(user=1,status="member",chat=-100) {
        const messages=[];
        return {chat:{id:chat,type:"supergroup"},from:{id:user},messages,
            reply:async(text,opts)=>{messages.push({text,opts});},
            answerCallbackQuery:async()=>{},editMessageReplyMarkup:async()=>{},
            api:{getChatMember:async()=>({status})}};
    }
    async function confirm(data,c) {
        c.match=data.match(callback[0]); assert.ok(c.match);
        await callback[1](c);
    }
    const states=()=>db.prepare("SELECT canceled FROM transactions ORDER BY id").all().map(r=>r.canceled);
    const logs=()=>db.prepare("SELECT transaction_id,changed_by FROM sale_void_log ORDER BY transaction_id").all().map(r=>({...r}));
    return {db,commands,ctx,confirm,states,logs,callbacks};
}

test("last cancellation logs once; stale and unauthorized confirmations cannot change data",async t=>{
    const f=fixture(t), owner=f.ctx(), stranger=f.ctx(9);
    await f.commands.get("undolast")(owner);
    const data=owner.messages[0].opts.reply_markup.buttons[0].data;
    await f.confirm(data,stranger);
    assert.deepEqual(f.states(),[0,0,0,0]);
    await f.confirm(data,owner);
    assert.deepEqual(f.states(),[0,1,0,0]);
    await f.confirm(data,owner);
    assert.deepEqual(f.logs(),[{transaction_id:2,changed_by:"1"}]);
    assert.doesNotMatch(owner.messages.map(x=>x.text).join("\n"),/До виплати|Комісія|Ставка/);
});
test("bulk cancellation requires admin and touches only the selected active shift",async t=>{
    const f=fixture(t), member=f.ctx(), admin=f.ctx(9,"administrator");
    await f.commands.get("undoall")(member);
    assert.match(member.messages[0].text,/Недостатньо прав/);
    await f.commands.get("undoall")(admin);
    const data=admin.messages[0].opts.reply_markup.buttons[0].data;
    await f.confirm(data,member);
    assert.deepEqual(f.states(),[0,0,0,0]);
    await f.confirm(data,admin);
    assert.deepEqual(f.states(),[1,1,0,0]);
    assert.deepEqual(f.logs(),[{transaction_id:1,changed_by:"9"},{transaction_id:2,changed_by:"9"}]);
});
test("audit failure and update count mismatch roll back both parts",async t=>{
    const f=fixture(t), admin=f.ctx(9,"administrator");
    f.db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON sale_void_log BEGIN SELECT RAISE(ABORT,'audit failure'); END");
    await assert.rejects(f.confirm("v:all:1:2:2",admin),/audit failure/);
    assert.deepEqual(f.states(),[0,0,0,0]); assert.deepEqual(f.logs(),[]);
    f.db.exec("DROP TRIGGER reject_log; CREATE TRIGGER skip_update BEFORE UPDATE ON transactions WHEN OLD.id=2 BEGIN SELECT RAISE(IGNORE); END");
    await assert.rejects(f.confirm("v:all:1:2:2",admin),/audit mismatch/);
    assert.deepEqual(f.states(),[0,0,0,0]); assert.deepEqual(f.logs(),[]);
});
test("malformed cross-chat transaction linked to the same shift cannot be canceled",async t=>{
    const f=fixture(t), admin=f.ctx(9,"administrator");
    // Such a row is inconsistent; never modify it via another chat's bulk operation.
    f.db.exec("INSERT INTO transactions VALUES(5,'-200','2','B',9,99000,'card',4950,'2026-12-20',0,1)");
    await f.commands.get("undoall")(admin);
    const data=admin.messages[0].opts.reply_markup.buttons[0].data;
    await f.confirm(data,admin);
    assert.deepEqual(f.states(),[1,1,0,0,0]);
    assert.deepEqual(f.logs(),[{transaction_id:1,changed_by:"9"},{transaction_id:2,changed_by:"9"}]);
});

test("receipt confirmation also rejects silently ignored audit writes",async t=>{
    const f=fixture(t), owner=f.ctx();
    f.db.exec("CREATE TRIGGER ignore_log BEFORE INSERT ON sale_void_log BEGIN SELECT RAISE(IGNORE); END");
    const callback=[...f.callbacks].find(([r])=>r instanceof RegExp && r.test("sv:confirm:2"));
    owner.match="sv:confirm:2".match(callback[0]);
    await assert.rejects(callback[1](owner),/audit mismatch/i);
    assert.deepEqual(f.states(),[0,0,0,0]);
    assert.deepEqual(f.logs(),[]);
});
