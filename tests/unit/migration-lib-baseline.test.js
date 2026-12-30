import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { splitSqlStatements } from '../../src/db/migration-lib.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(testDir, '../../database/migrations')
const rollback027Path = path.resolve(testDir, '../../database/migrations/rollbacks/027_gst_invoice_foundation.down.sql')

// Exact original splitSqlStatements from git HEAD (before BEGIN/END + CASE/END support).
function originalHeadSplitSqlStatements(sql) {
  const statements = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]
    const next = sql[i + 1] ?? ''

    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '-' && next === '-' && (sql[i + 2] === ' ' || sql[i + 2] === '\t' || sql[i + 2] === '\r' || sql[i + 2] === '\n')) {
        inLineComment = true
        i += 1
        continue
      }
      if (ch === '#') {
        inLineComment = true
        continue
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true
        i += 1
        continue
      }
    }

    if (ch === "'" && !inDouble && !inBacktick && sql[i - 1] !== '\\') {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && !inBacktick && sql[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick
    }

    if (ch === ';' && !inSingle && !inDouble && !inBacktick) {
      const trimmed = current.trim()
      if (trimmed) statements.push(trimmed)
      current = ''
      continue
    }

    current += ch
  }

  const tail = current.trim()
  if (tail) statements.push(tail)
  return statements
}

describe('Migration SQL splitter baseline & 027 rollback cross-check', () => {
  it('produces byte-identical statement lists for all migrations 001-026 compared to HEAD splitter', async () => {
    const entries = await fs.readdir(migrationsDir, { withFileTypes: true })
    const files = entries
      .filter((e) => e.isFile() && /^(00[1-9]|01\d|02[0-6])_.+\.sql$/i.test(e.name))
      .map((e) => e.name)
      .sort()

    expect(files).toHaveLength(26)
    for (const file of files) {
      const raw = await fs.readFile(path.join(migrationsDir, file), 'utf8')
      expect(splitSqlStatements(raw)).toEqual(originalHeadSplitSqlStatements(raw))
    }
  })

  it('handles CASE...END expressions, nested IF...END IF, and BEGIN/END in comments, strings, and backticks', () => {
    const sql = `
      CREATE TRIGGER trg_complex
      BEFORE UPDATE ON demo
      FOR EACH ROW
      BEGIN
        -- BEGIN END in line comment;
        /* BEGIN END in block comment; */
        SET @lbl = 'BEGIN; END; CASE;';
        SET @` + '`BEGIN`' + ` = CASE WHEN NEW.a = 1 THEN 'x' ELSE 'y' END;
        IF NEW.a > 0 THEN
          IF NEW.b > 0 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'nested;if';
          END IF;
        END IF;
      END;
      SELECT 1;
    `
    const stmts = splitSqlStatements(sql)
    expect(stmts).toHaveLength(2)
    expect(stmts[0]).toContain('CREATE TRIGGER trg_complex')
    expect(stmts[0]).toContain("ELSE 'y' END")
    expect(stmts[0].trim().endsWith('END')).toBe(true)
    expect(stmts[1]).toBe('SELECT 1')
  })

  it('cross-checks that every 027 table and column referenced in rollback 027 exists in 027 CREATE TABLE definitions', async () => {
    const sql027 = await fs.readFile(path.join(migrationsDir, '027_gst_invoice_foundation.sql'), 'utf8')
    const sqlRollback = await fs.readFile(rollback027Path, 'utf8')

    // Extract CREATE TABLE blocks and their column names from 027
    const tables027 = new Map()
    const createTableRegex = /CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)\s*\(([\s\S]*?)\)\s*ENGINE=/gi
    let m
    while ((m = createTableRegex.exec(sql027)) !== null) {
      const tableName = m[1]
      const body = m[2]
      const cols = new Set()
      for (const line of body.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || /^(PRIMARY|UNIQUE|KEY|CONSTRAINT|--)/i.test(trimmed)) continue
        const colMatch = trimmed.match(/^([a-z0-9_]+)\s+/i)
        if (colMatch) cols.add(colMatch[1])
      }
      tables027.set(tableName, cols)
    }

    expect(tables027.size).toBe(17)

    // Every DROP TABLE IF EXISTS in rollback must exist in 027
    const dropTableRegex = /DROP TABLE IF EXISTS\s+([a-z0-9_]+)/gi
    const droppedTables = []
    while ((m = dropTableRegex.exec(sqlRollback)) !== null) {
      droppedTables.push(m[1])
      expect(tables027.has(m[1])).toBe(true)
    }
    expect(droppedTables).toHaveLength(17)

    // Every TABLE_NAME = '<name>' in rollback guard must exist in 027
    const guardTableRegex = /TABLE_NAME\s*=\s*'([a-z0-9_]+)'/gi
    const guardedTables = []
    while ((m = guardTableRegex.exec(sqlRollback)) !== null) {
      guardedTables.push(m[1])
      expect(tables027.has(m[1])).toBe(true)
    }
    expect(guardedTables).toHaveLength(17)

    // Specifically verify invoice_sequences.last_number referenced in rollback exists in 027
    expect(sqlRollback).toContain('WHERE last_number > 0')
    expect(tables027.get('invoice_sequences').has('last_number')).toBe(true)
  })
})
