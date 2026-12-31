const realAccount = "id <> 'local-web' AND username_normalized <> 'local'";
const phoneRoute = "d.id, d.last_seen_at AS lastSeenAt, n.origin AS relayOrigin, n.updated_at AS relayUpdatedAt";
const deviceSource = `FROM cloud_devices d LEFT JOIN cloud_node_directory n
  ON n.user_id = d.user_id AND n.device_id = d.id`;

export function createCloudAdminSqliteStore(database) {
  const search = query => `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  function activityFilter(category, scope) {
    const from = "FROM account_activity a LEFT JOIN users u ON u.id = a.user_id WHERE a.category = ?";
    if (scope.kind === "admin") {
      return { sql: `${from} AND (? = '' OR u.username_display LIKE ? ESCAPE '\\')`,
        params: [category, scope.query, search(scope.query)] };
    }
    return { sql: `${from} AND a.user_id = ?`, params: [category, scope.userId] };
  }
  const searchWhere = `${realAccount} AND username_display LIKE ? ESCAPE '\\'`;
  return {
    isAdmin(userId) {
      return Boolean(database.prepare(`SELECT 1 FROM users WHERE id = ? AND is_admin = 1 AND ${realAccount}`).get(userId));
    },
    activeDeviceOwner(deviceId) {
      return database.prepare(`SELECT ${phoneRoute}, u.username_display AS username ${deviceSource}
        JOIN (SELECT id, username_display FROM users WHERE ${realAccount}) u ON u.id = d.user_id
        WHERE d.id = ? AND d.revoked_at IS NULL`).get(deviceId) ?? null;
    },
    primaryWorkspaceOwner() {
      return database.prepare(`SELECT id FROM users WHERE is_admin = 1 AND ${realAccount}
        ORDER BY created_at, id LIMIT 1`).get()?.id ?? null;
    },
    hasAccount(userId) {
      return Boolean(database.prepare(`SELECT 1 FROM users WHERE id = ? AND ${realAccount}`).get(userId));
    },
    countAccounts(query) {
      return database.prepare(`SELECT COUNT(*) AS total FROM users WHERE ${searchWhere}`).get(search(query)).total;
    },
    listAccounts(query, limit, offset) {
      return database.prepare(`SELECT id, username_display AS username, is_admin AS admin, created_at AS createdAt
        FROM users WHERE ${searchWhere} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`).all(search(query), limit, offset);
    },
    countInvites() {
      return database.prepare("SELECT COUNT(*) AS total FROM cloud_invites").get().total;
    },
    listInvites(limit, offset) {
      return database.prepare(`SELECT i.id, i.created_at AS createdAt, i.expires_at AS expiresAt,
        i.used_at AS usedAt, u.username_display AS usedBy, i.revoked_at AS revokedAt
        FROM cloud_invites i LEFT JOIN users u ON u.id = i.used_by_user_id
        ORDER BY i.created_at DESC, i.rowid DESC LIMIT ? OFFSET ?`).all(limit, offset);
    },
    issueInvites(count, issue) {
      // The auth service uses this same database connection for each single-use code.
      return database.transaction(() => Array.from({ length: count }, () => issue()))();
    },
    revokeInvite(id, now) {
      return database.prepare(`UPDATE cloud_invites SET revoked_at = ?
        WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).run(now, id, now).changes === 1;
    },
    listDevices(userId, limit) {
      return database.prepare(`SELECT ${phoneRoute}, d.name, d.platform, d.revoked_at AS revokedAt
        ${deviceSource} WHERE d.user_id = ? ORDER BY d.revoked_at IS NOT NULL, d.last_seen_at DESC LIMIT ?`).all(userId, limit);
    },
    countActivity(category, scope) {
      const { sql, params } = activityFilter(category, scope);
      return database.prepare(`SELECT COUNT(*) AS total ${sql}`).get(...params).total;
    },
    listActivity(category, scope, limit, offset) {
      const { sql, params } = activityFilter(category, scope);
      return database.prepare(`SELECT u.username_display AS username, a.operation, a.source, a.ip, a.status,
        a.occurred_at AS occurredAt ${sql} ORDER BY a.id DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
    },
    listLogins(userId, limit) {
      return database.prepare(`SELECT device_name AS device, created_at AS createdAt, last_seen_at AS lastSeenAt,
        expires_at AS expiresAt, revoked_at AS revokedAt FROM auth_sessions WHERE user_id = ?
        ORDER BY last_seen_at DESC LIMIT ?`).all(userId, limit);
    },
    listBotSessions(limit) {
      return database.prepare(`SELECT id, title, status, updated,
        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.cloudSourceDeviceId') END AS sourceDeviceId FROM sessions
        WHERE id = 'personal-agent' OR (id >= 'personal-agent:' AND id < 'personal-agent;')
        ORDER BY updated DESC, id LIMIT ?`).all(limit);
    },
    readSourceDeviceLabels(userId, ids) {
      if (!ids.length) return new Map();
      const argumentsList = ids.map(() => "?").join(", ");
      const browsers = database.prepare(`SELECT device_id AS id, device_name AS name FROM auth_sessions
        WHERE user_id = ? AND device_id IN (${argumentsList}) ORDER BY last_seen_at`).all(userId, ...ids);
      const computers = database.prepare(`SELECT id, name FROM cloud_devices
        WHERE user_id = ? AND id IN (${argumentsList})`).all(userId, ...ids);
      return new Map([...browsers, ...computers].map(device => [device.id, device.name || "浏览器"]));
    },
  };
}
