import { dbGet } from '../services/db.js';

const ROLE_LEVELS = {
  viewer: 1,
  editor: 2,
  owner: 3,
};

export function resolveAdminContext(req, _res, next) {
  req.adminActor = {
    id: req.header('x-admin-id') || 'owner-1',
    name: req.header('x-admin-name') || 'Sumit (Owner)',
    role: req.header('x-admin-role') || 'owner',
  };
  next();
}

/**
 * Enforces minimum role level against live team directory in RTDB.
 */
export function requireRole(minRole) {
  const minLevel = ROLE_LEVELS[minRole] || 1;

  return async (req, res, next) => {
    try {
      const actorId = req.adminActor?.id;
      const team = (await dbGet('team')) || {};
      const member = actorId ? team[actorId] : null;

      // If team directory has entries and actor is found, use authoritative role from DB
      const effectiveRole = member ? member.role : req.adminActor?.role || 'viewer';
      if (member && member.status === 'removed') {
        return res.status(403).json({ error: 'Your team access has been revoked.' });
      }

      const level = ROLE_LEVELS[effectiveRole] || 0;
      if (level < minLevel) {
        return res.status(403).json({
          error: `Insufficient permissions. Required role: ${minRole}, your role: ${effectiveRole}.`,
        });
      }

      req.adminActor.role = effectiveRole;
      if (member?.name) req.adminActor.name = member.name;
      next();
    } catch (err) {
      next(err);
    }
  };
}
