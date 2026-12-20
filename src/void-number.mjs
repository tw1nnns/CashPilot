export function voidNumber(db, chatId, shiftId, number, actor, now = Date.now()) {
    db.exec("BEGIN IMMEDIATE");
    try {
        const rows = db.prepare(`
            SELECT id FROM transactions
            WHERE chat_id = ? AND shift_id = ? AND sale_number = ? AND canceled = 0
        `).all(chatId, shiftId, number);
        const cancel = db.prepare("UPDATE transactions SET canceled = 1 WHERE id = ? AND canceled = 0");
        const log = db.prepare("INSERT INTO sale_void_log (transaction_id, changed_by, changed_at) VALUES (?, ?, ?)");
        let changes = 0;
        for (const row of rows) {
            if (cancel.run(row.id).changes) {
                if (log.run(row.id, actor, now).changes !== 1) throw new Error("Sale void audit mismatch");
                changes++;
            }
        }
        db.exec("COMMIT");
        return { changes };
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}
