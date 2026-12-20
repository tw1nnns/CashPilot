import { closeSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

function requireUnused(path) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try {
            lstatSync(path + suffix);
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        throw new Error('Цільова база або її службовий файл уже існує. Виберіть нову назву.');
    }
}

async function createBackup(source, output) {
    const sourceStat = statSync(source);
    if (!sourceStat.isFile() || !sourceStat.size) {
        throw new Error('Джерело має бути непорожнім файлом SQLite.');
    }
    requireUnused(output);
    const staging = mkdtempSync(join(dirname(output), '.cashpilot-backup-'));
    const tmp = join(staging, 'snapshot.sqlite');
    try {
        closeSync(openSync(tmp, 'wx', 0o600));
        const db = new DatabaseSync(source, {readOnly: true, timeout: 5000});
        try { await backup(db, tmp); }
        finally { db.close(); }

        const snapshot = new DatabaseSync(tmp);
        try {
            const {journal_mode} = snapshot.prepare('PRAGMA journal_mode=DELETE').get();
            if (journal_mode !== 'delete') throw new Error('Не вдалося створити самодостатній файл SQLite.');
            const tables = snapshot.prepare(
                "SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('transactions','shifts','sale_receipts')"
            ).get();
            if (tables.n !== 3) throw new Error('У джерелі немає потрібних таблиць CashPilot.');
            const check = snapshot.prepare('PRAGMA integrity_check(1)').get();
            if (check.integrity_check !== 'ok') throw new Error('Копія не пройшла перевірку цілісності SQLite.');
        } finally { snapshot.close(); }

        requireUnused(output);
        // Publish the verified file atomically. linkSync fails if the name was
        // taken during verification, unlike rename which can replace it.
        linkSync(tmp, output);
    } finally {
        rmSync(staging, {recursive: true, force: true});
    }
}

const args = process.argv.slice(2);
if (args.length !== 2 || args.some(arg => !arg.trim())) {
    console.error('Використання: node scripts/backup.mjs <джерело.sqlite> <нова-копія.sqlite>');
    process.exitCode = 1;
} else {
    try {
        await createBackup(resolve(args[0]), resolve(args[1]));
        console.log('Резервну копію створено і перевірено.');
    } catch (error) {
        console.error('Не вдалося створити резервну копію:', error.message);
        process.exitCode = 1;
    }
}
