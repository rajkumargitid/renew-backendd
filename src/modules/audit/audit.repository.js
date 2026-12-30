export async function recordAuditLog(executor, { actorId = null, action, entityType, entityId, metadata = null }) {
  const [res] = await executor.query(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, redacted_metadata)
     VALUES (?, ?, ?, ?, ?)`,
    [actorId, action, entityType, String(entityId), metadata ? JSON.stringify(metadata) : null],
  )
  return res?.insertId ? Number(res.insertId) : null
}
