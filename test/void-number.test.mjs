import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { voidNumber } from "../src/void-number.mjs";
function setup(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`CREATE TABLE transactions(id INTEGER PRIMARY KEY, chat_id TEXT, shift_id INTEGER, sale_number INTEGER, canceled INTEGER);
    CREATE TABLE sale_void_log(transaction_id INTEGER, changed_by TEXT, changed_at INTEGER);
    INSERT INTO transactions VALUES (1,'a',1,7,0),(2,'b',1,7,0),(3,'a',2,7,0),(4,'a',1,7,1);`);
    return db;
}
test("numbered undo logs once and isolates chat and shift", t => {
    const db = setup(t);
    assert.equal(voidNumber(db,"a",1,7,"actor",123).changes,1);
    assert.equal(voidNumber(db,"a",1,7,"actor",124).changes,0);
    assert.deepEqual(db.prepare("SELECT canceled FROM transactions ORDER BY id").all().map(r=>r.canceled),[1,0,0,1]);
    assert.deepEqual({...db.prepare("SELECT * FROM sale_void_log").get()},{transaction_id:1,changed_by:"actor",changed_at:123});
    assert.equal(db.prepare("SELECT count(*) AS n FROM sale_void_log").get().n,1);
});
test("audit failure rolls back cancellation", t => {
    const db = setup(t);
    db.exec("CREATE TRIGGER fail_log BEFORE INSERT ON sale_void_log BEGIN SELECT RAISE(ABORT,'audit failure'); END");
    assert.throws(()=>voidNumber(db,"a",1,7,"actor"),/audit failure/);
    assert.equal(db.prepare("SELECT canceled FROM transactions WHERE id=1").get().canceled,0);
});
test("a silently ignored audit insert cannot commit an unlogged cancellation", t => {
    const db=setup(t);
    db.exec("CREATE TRIGGER ignore_log BEFORE INSERT ON sale_void_log BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(()=>voidNumber(db,"a",1,7,"actor"),/audit mismatch/i);
    assert.equal(db.prepare("SELECT canceled FROM transactions WHERE id=1").get().canceled,0);
});
