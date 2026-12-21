import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

const commands = new Map(), callbacks = new Map();
const directory = mkdtempSync(join(tmpdir(), "cashpilot-payroll-"));
const previous = process.cwd();
let db;
const date = "2026-12-20";
const time = Date.parse("2026-12-20T12:00:00+02:00");
const realNow = Date.now;

before(async () => {
    Date.now = () => time;
    process.chdir(directory);
    globalThis.payrollHandlers = { commands, callbacks };
    const stub = "data:text/javascript," + encodeURIComponent(
        "export class Bot {" +
        "command(keys,fn){for(const key of [keys].flat()) globalThis.payrollHandlers.commands.set(key,fn)}" +
        "callbackQuery(keys,fn){for(const key of [keys].flat()) globalThis.payrollHandlers.callbacks.set(key,fn)}" +
        "on(){} use(){} catch(){} start(){} } export class InlineKeyboard {text(){return this} row(){return this}}"
    );
    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === "grammy") return {url:stub,shortCircuit:true};
            if (specifier === "dotenv/config") return {url:"data:text/javascript,export%20%7B%7D",shortCircuit:true};
            return nextResolve(specifier,context);
        }
    });
    // Synthetic settings, independent of any shell configuration.
    const {DEFAULT_COMMISSION,DEFAULT_SHIFT_RATE}=process.env;
    process.env.DEFAULT_COMMISSION="6.25";
    process.env.DEFAULT_SHIFT_RATE="813";
    try { await import("../src/index.js"); }
    finally {
        for (const [key,value] of Object.entries({DEFAULT_COMMISSION,DEFAULT_SHIFT_RATE})) {
            if (value===undefined) delete process.env[key];
            else process.env[key]=value;
        }
        hooks.deregister();
        delete globalThis.payrollHandlers;
    }
    db = new DatabaseSync(join(directory,"data","cashpilot.sqlite"));
    const shift = db.prepare("INSERT INTO shifts VALUES (?,?,?,?,?,?,?,?)");
    shift.run(1,"-100","1","A",time-7200000,time-3600000,70000,5);
    shift.run(2,"-100","1","A",time-1800000,null,80000,5);
    shift.run(3,"-100","2","B",time-10800000,time-7200000,90000,5);
    shift.run(4,"-999","1","A",time-1800000,null,990000,5);
    shift.run(5,"-100","1","A",Date.parse("2026-12-19T23:59:00+02:00"),time-10800000,60000,5);
    const sale = db.prepare(`INSERT INTO transactions(chat_id,user_id,employee,sale_number,message_id,amount,payment,commission,sale_date,canceled,shift_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    sale.run("-100","1","A",1,1,100000,"cash",5000,date,0,1);
    sale.run("-100","1","A",1,2,200000,"card",10000,date,0,2);
    sale.run("-100","1","A",2,3,70000,"cash",3500,date,1,2);
    sale.run("-100","2","B",1,4,80000,"cash",4000,date,0,3);
    sale.run("-999","1","A",1,5,999000,"card",49950,date,0,4);
    sale.run("-100","1","A",1,6,40000,"card",2000,"2026-12-19",0,5);
});
after(() => {
    db?.close(); Date.now=realNow; process.chdir(previous);
    rmSync(directory,{recursive:true,force:true});
});
async function invoke(kind,key,{user=1,chat=-100,type="supergroup",fail=false,senderChat,missing=false,bot=false}={}) {
    const replies=[], privateMessages=[];
    const registry=kind==="command"?commands:callbacks;
    const regex=[...registry.keys()].find(k=>k instanceof RegExp && k.test(key));
    const handler=registry.get(key) ?? registry.get(regex);
    assert.ok(handler, "handler missing: "+key);
    await handler({
        chat:{id:chat,type}, from:missing ? undefined : {id:user,is_bot:bot}, senderChat, match:regex ? key.match(regex) : "",
        answerCallbackQuery:async()=>{},
        editMessageReplyMarkup:async()=>{},
        editMessageText:async text=>replies.push(text),
        reply:async text=>{replies.push(text); return {chat:{id:chat},message_id:999}},
        api:{getChatMember:async()=>({status:"administrator"}),deleteMessage:async()=>{},sendMessage:async(id,text)=>{
            if (fail) throw Error("Forbidden: bot was blocked");
            privateMessages.push({id,text});
        }}
    });
    return {replies,privateMessages};
}
test("salary uses stored rates per own shift and all valid sales within shifts closed today or active", async()=>{
    const {replies,privateMessages}=await invoke("callback","salary");
    assert.equal(privateMessages.length,1);
    assert.equal(privateMessages[0].id,1);
    // Two completed shifts today (one overnight) + active: 700 + 600 + 800 + 50 + 20 + 100 = 2270.
    assert.match(privateMessages[0].text,/2270\.00 грн/);
    assert.match(privateMessages[0].text,/2100\.00 грн/);
    assert.match(privateMessages[0].text,/170\.00 грн/);
    assert.doesNotMatch(replies.join("\n"),/грн/);
});
test("salary command and button agree",async()=>{
    const command=await invoke("command","salary");
    const button=await invoke("callback","salary");
    assert.deepEqual(command.privateMessages,button.privateMessages);
});
test("user without shifts gets zero, never a default rate",async()=>{
    const {privateMessages}=await invoke("callback","salary",{user:99});
    assert.equal(privateMessages.length,1);
    assert.match(privateMessages[0].text,/0\.00 грн/);
    assert.doesNotMatch(privateMessages[0].text,/813\.00 грн/);
});
test("DM failure never leaks payroll to group",async()=>{
    const {replies,privateMessages}=await invoke("callback","salary",{fail:true});
    assert.equal(privateMessages.length,0);
    assert.doesNotMatch(replies.join("\n"),/грн/);
    assert.match(replies.join("\n"),/start/i);
});
test("personal sales report is private and contains no salary",async()=>{
    for (const [kind,key] of [["command","today"],["callback","personal"]]) {
        const {replies,privateMessages}=await invoke(kind,key);
        assert.equal(privateMessages.length,1);
        assert.equal(privateMessages[0].id,1);
        assert.match(privateMessages[0].text,/3000\.00 грн/);
        assert.doesNotMatch(privateMessages[0].text,/Зарплата|Ставка/);
        assert.doesNotMatch(replies.join("\n"),/грн/);
    }
});
test("group reports retain sales but never disclose employee compensation",async()=>{
    for (const [kind,key] of [["command","report"],["callback","report"],["command","shift"],["callback","shift:current"]]) {
        const {replies}=await invoke(kind,key,{user:99});
        assert.match(replies.join("\n"),/грн/);
        assert.doesNotMatch(replies.join("\n"),/Комісія|Ставка|До виплати|Зарплата/);
    }
});

test("private chat delivers its own payroll without sending a second message",async()=>{
    db.prepare("INSERT INTO shifts VALUES (?,?,?,?,?,?,?,?)").run(6,"1","1","A",time-1000,null,50000,5);
    const {replies,privateMessages}=await invoke("command","salary",{chat:1,type:"private"});
    assert.equal(privateMessages.length,0);
    assert.match(replies.join("\n"),/500\.00 грн/);
});
test("numbered void confirmation does not disclose salary in group",async()=>{
    const {replies}=await invoke("callback","sv:confirm:2");
    assert.match(replies.join("\n"),/АНУЛЬОВАНО/);
    assert.doesNotMatch(replies.join("\n"),/Комісія|Ставка|До виплати/);
    assert.equal(db.prepare("SELECT canceled FROM transactions WHERE id=2").get().canceled,1);
});
test("closing group shift does not disclose salary",async()=>{
    const {replies}=await invoke("callback","shift:confirm:2");
    assert.match(replies.join("\n"),/ЗМІНУ ЗАКРИТО/);
    assert.doesNotMatch(replies.join("\n"),/Комісія|Ставка|До виплати/);
    assert.equal(db.prepare("SELECT closed_at FROM shifts WHERE id=2").get().closed_at,time);
});

test("anonymous, bot and unidentified callers cannot receive personal financial reports", async()=>{
    for (const key of ["salary","today"]) {
        for (const opts of [{senderChat:{id:-100}}, {missing:true}, {bot:true}]) {
            const {replies,privateMessages}=await invoke("command",key,opts);
            assert.deepEqual(privateMessages,[]);
            assert.doesNotMatch(replies.join("\n"),/грн/);
        }
    }
});

for (const type of ["group", "supergroup"]) {
    test("settings hide default compensation in " + type, async()=>{
        const {replies,privateMessages}=await invoke("callback","settings",{type});
        assert.equal(replies.length,1);
        assert.deepEqual(privateMessages,[]);
        assert.doesNotMatch(replies[0],/Комісія:|Ставка:/);
        assert.match(replies[0],/особистому чаті/);
        assert.match(replies[0],/31 - 450 нал[\s\S]*32 - 450 карта/);
    });
}
test("settings retain default compensation and help in a private chat",async()=>{
    const {replies,privateMessages}=await invoke("callback","settings",{chat:1,type:"private"});
    assert.equal(replies.length,1);
    assert.deepEqual(privateMessages,[]);
    assert.match(replies[0],/Комісія: 6\.25%/);
    assert.match(replies[0],/Ставка: 813 грн/);
    assert.match(replies[0],/31 - 450 нал[\s\S]*32 - 450 карта/);
});
