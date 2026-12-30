import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export function normalizeSql(sql) {
  return sql.replace(/\r\n/g, '\n').trim()
}

export function sha256Sql(sql) {
  return crypto.createHash('sha256').update(normalizeSql(sql), 'utf8').digest('hex')
}

export function splitSqlStatements(sql) {
  const statements = []
  let current = ''
  let inSingle = false
  let inDouble = false
  let inBacktick = false
  let inLineComment = false
  let inBlockComment = false
  let beginEndDepth = 0
  let caseExprDepth = 0

  const isIdentChar = (c) => Boolean(c && /[A-Za-z0-9_]/.test(c))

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

      if (!isIdentChar(sql[i - 1])) {
        const rest = sql.slice(i)
        if (/^CASE\b/i.test(rest)) {
          caseExprDepth += 1
        } else if (/^BEGIN\b/i.test(rest) && !/^BEGIN\s+(WORK|TRANSACTION)\b/i.test(rest)) {
          beginEndDepth += 1
        } else if (/^END\s+CASE\b/i.test(rest)) {
          if (caseExprDepth > 0) caseExprDepth -= 1
        } else if (
          /^END\b/i.test(rest) &&
          !/^END\s+(IF|LOOP|WHILE|REPEAT)\b/i.test(rest)
        ) {
          if (caseExprDepth > 0) {
            caseExprDepth -= 1
          } else if (beginEndDepth > 0) {
            beginEndDepth -= 1
          }
        }
      }
    }

    if (ch === "'" && !inDouble && !inBacktick && sql[i - 1] !== '\\') {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && !inBacktick && sql[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '`' && !inSingle && !inDouble) {
      inBacktick = !inBacktick
    }

    if (ch === ';' && !inSingle && !inDouble && !inBacktick && beginEndDepth === 0) {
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

export async function loadSqlFiles(dirPath) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile() && /^\d+_.+\.sql$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en'))

  const loaded = []
  for (const name of files) {
    const fullPath = path.join(dirPath, name)
    const raw = await fs.readFile(fullPath, 'utf8')
    loaded.push({
      version: name,
      fullPath,
      checksum: sha256Sql(raw),
      statements: splitSqlStatements(raw),
    })
  }
  return loaded
}
