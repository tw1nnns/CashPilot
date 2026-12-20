export function installGroupMigration(bot, db) {
    function migrateGroup(oldId, newId) {
        const oldChat = String(oldId);
        const newChat = String(newId);

        if (oldChat === newChat) return;

        db.exec("BEGIN IMMEDIATE");

        try {
            db.prepare(
                "UPDATE shifts SET chat_id = ? WHERE chat_id = ?"
            ).run(newChat, oldChat);

            db.prepare(
                "UPDATE transactions SET chat_id = ? WHERE chat_id = ?"
            ).run(newChat, oldChat);

            db.exec("COMMIT");

            console.log(
                `GROUP MIGRATION: ${oldChat} -> ${newChat}`
            );
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    bot.use(async (ctx, next) => {
        const msg = ctx.message;

        if (msg?.migrate_to_chat_id) {
            migrateGroup(
                msg.chat.id,
                msg.migrate_to_chat_id
            );
            return;
        }

        if (msg?.migrate_from_chat_id) {
            migrateGroup(
                msg.migrate_from_chat_id,
                msg.chat.id
            );
            return;
        }

        return next();
    });
}
