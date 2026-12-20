import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url));
const cli = (source, output) => spawnSync(process.execPath, [script, source, output], {
    encoding: 'utf8', timeout: 10000,
});

function rejectBackup(source, output) {
    const result = cli(source, output);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Не вдалося створити резервну копію/);
    return result.stderr;
}

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'cp-backup-test-'));
    const source = join(dir, 'source.sqlite');
    const output = join(dir, 'backup.sqlite');
    const db = new DatabaseSync(source);
    t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE shifts(id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL);
        CREATE TABLE transactions(id INTEGER PRIMARY KEY, shift_id INTEGER, amount INTEGER);
        CREATE TABLE sale_receipts(id INTEGER PRIMARY KEY, transaction_id INTEGER, file_id TEXT);
        INSERT INTO shifts VALUES(1, 'synthetic');
        INSERT INTO transactions VALUES(1, 1, 12345);
        INSERT INTO sale_receipts VALUES(1, 1, 'synthetic-receipt');
    `);
    return {db, dir, source, output};
}

test('committed WAL data is recoverable from a standalone snapshot', t => {
    const {db, dir, source, output} = fixture(t);
    db.exec('BEGIN; INSERT INTO transactions VALUES(2, 1, 99999)');
    assert.ok(statSync(source + '-wal').size > 0);
    const result = cli(source, output);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!existsSync(output + '-wal'));
    assert.ok(!existsSync(output + '-shm'));
    if (process.platform !== 'win32') assert.equal(statSync(output).mode & 0o077, 0);
    const restorePath = join(dir, 'standalone-test.sqlite');
    copyFileSync(output, restorePath);
    const restored = new DatabaseSync(restorePath, {readOnly: true});
    try {
        assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        assert.equal(restored.prepare('SELECT SUM(amount) AS total FROM transactions').get().total, 12345);
        assert.equal(restored.prepare('SELECT chat_id FROM shifts').get().chat_id, 'synthetic');
        assert.equal(restored.prepare('SELECT file_id FROM sale_receipts').get().file_id, 'synthetic-receipt');
    } finally { restored.close(); }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 2);
    db.exec('ROLLBACK');
});

test('existing backup, source and stale SQLite sidecar are not overwritten', t => {
    const {db, source, output} = fixture(t);
    writeFileSync(output, 'prior backup');
    assert.match(rejectBackup(source, output), /уже існує/);
    assert.equal(readFileSync(output, 'utf8'), 'prior backup');
    assert.match(rejectBackup(source, source), /уже існує/);
    assert.equal(db.prepare('SELECT amount FROM transactions').get().amount, 12345);
    const stale = output + '.old';
    writeFileSync(stale + '-wal', 'stale journal');
    assert.match(rejectBackup(source, stale), /уже існує/);
    assert.ok(!existsSync(stale));
});

test('missing, unrelated and corrupt input do not leave a partial backup', t => {
    const {dir, output} = fixture(t);
    const absent = join(dir, 'absent.sqlite');
    const unrelated = join(dir, 'unrelated.sqlite');
    const corrupt = join(dir, 'corrupt.sqlite');
    const other = new DatabaseSync(unrelated);
    other.exec('CREATE TABLE unrelated(id INTEGER)');
    other.close();
    writeFileSync(corrupt, 'not SQLite');
    for (const source of [absent, unrelated, corrupt]) {
        rejectBackup(source, output);
        assert.ok(!existsSync(absent));
        assert.ok(!existsSync(output));
        assert.ok(!readdirSync(dir).some(name => name.startsWith('.cashpilot-backup-')));
    }
});
