import mysql from 'mysql2/promise'
import { buildDbSecurityOptions } from './db-security.js'
import { readEnv } from './env.js'

export function createPool(config = readEnv()) {
  const securityOptions = buildDbSecurityOptions({ ...process.env, ...config })
  return mysql.createPool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    charset: 'UTF8MB4_GENERAL_CI',
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT || 15),
    queueLimit: Number(process.env.DB_QUEUE_LIMIT || 100),
    connectTimeout: 10_000,
    enableKeepAlive: true,
    decimalNumbers: true,
    ...securityOptions,
  })
}
