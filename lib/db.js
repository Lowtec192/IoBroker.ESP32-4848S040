'use strict';

/**
 * SQLite-Datenbank des Adapters (node:sqlite, in Node.js ab 22.13 eingebaut):
 *   series/raw/hourly   Verläufe, siehe lib/history.js
 *   events              Ereignisprotokoll der Panels
 *   backups             Verzeichnis der Sicherungen, siehe lib/backup.js
 */

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = [
    `CREATE TABLE IF NOT EXISTS series (
        sid INTEGER PRIMARY KEY, oid TEXT NOT NULL UNIQUE, type TEXT NOT NULL DEFAULT 'number',
        mode TEXT NOT NULL DEFAULT 'interval', auto INTEGER NOT NULL DEFAULT 0, autoOff INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS raw (
        sid INTEGER NOT NULL, ts INTEGER NOT NULL, val REAL NOT NULL, PRIMARY KEY (sid, ts)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS hourly (
        sid INTEGER NOT NULL, ts INTEGER NOT NULL, val REAL NOT NULL, mn REAL NOT NULL, mx REAL NOT NULL,
        PRIMARY KEY (sid, ts)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, serial TEXT NOT NULL, ts INTEGER NOT NULL, msg TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS events_ts ON events (ts)',
    `CREATE TABLE IF NOT EXISTS backups (
        id INTEGER PRIMARY KEY, serial TEXT NOT NULL, board TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
        ts INTEGER NOT NULL, kind TEXT NOT NULL, secrets INTEGER NOT NULL, hash TEXT NOT NULL,
        settings TEXT NOT NULL, files TEXT NOT NULL)`,
    'CREATE INDEX IF NOT EXISTS backups_serial ON backups (serial, ts)',
];

/**
 * node:sqlite ohne die "experimental"-Warnung laden, die sonst bei jedem Start im Log steht
 *
 * @returns {typeof import('node:sqlite')} Modul
 */
function loadSqlite() {
    const warn = process.emitWarning;
    process.emitWarning = () => undefined;
    try {
        return require('node:sqlite');
    } finally {
        process.emitWarning = warn;
    }
}

/** Dünne Hülle um node:sqlite mit vorbereiteten Anweisungen */
class Db {
    /** @param {string} file Pfad der Datenbankdatei */
    constructor(file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // erst hier laden: ältere Node-Versionen haben das Modul nicht, der Rest des Adapters läuft dann weiter
        const { DatabaseSync } = loadSqlite();
        this.file = file;
        this.db = new DatabaseSync(file);
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
        for (const s of SCHEMA) {
            this.db.exec(s);
        }
        this.db.exec('PRAGMA user_version = 1');
        /** @type {Map<string, import('node:sqlite').StatementSync>} */
        this.stmts = new Map();
    }

    /**
     * @param {string} sql Anweisung
     * @returns {import('node:sqlite').StatementSync} vorbereitet
     */
    _p(sql) {
        let s = this.stmts.get(sql);
        if (!s) {
            s = this.db.prepare(sql);
            this.stmts.set(sql, s);
        }
        return s;
    }

    /**
     * @param {string} sql Anweisung
     * @param {...any} args Werte
     */
    run(sql, ...args) {
        return this._p(sql).run(...args);
    }

    /**
     * @param {string} sql Abfrage
     * @param {...any} args Werte
     * @returns {any} erste Zeile oder undefined
     */
    get(sql, ...args) {
        return this._p(sql).get(...args);
    }

    /**
     * @param {string} sql Abfrage
     * @param {...any} args Werte
     * @returns {any[]} Zeilen
     */
    all(sql, ...args) {
        return this._p(sql).all(...args);
    }

    /**
     * Mehrere Anweisungen ganz oder gar nicht
     *
     * @param {() => void} fn Inhalt
     */
    tx(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            fn();
            this.db.exec('COMMIT');
        } catch (e) {
            this.db.exec('ROLLBACK');
            throw e;
        }
    }

    /** @returns {number} Größe in Byte (mit WAL-Datei) */
    size() {
        let n = 0;
        for (const f of [this.file, `${this.file}-wal`]) {
            try {
                n += fs.statSync(f).size;
            } catch {
                // gibt es noch nicht
            }
        }
        return n;
    }

    /** WAL in die Hauptdatei zurückschreiben, damit eine Dateikopie (ioBroker-Backup) vollständig ist */
    checkpoint() {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }

    /** Schließen; schreibt die WAL-Datei zurück */
    close() {
        this.stmts.clear();
        this.db.close();
    }
}

module.exports = { Db };
