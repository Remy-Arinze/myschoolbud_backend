-- The calendar is guarded by EVENTS on the server. Give everyone who holds CALENDAR the same
-- level on EVENTS, so nobody loses the calendar when the dashboard switches to EVENTS.
-- Data only; the CALENDAR enum value stays.
INSERT INTO "StaffPermission" ("id", "adminId", "permissionId", "createdAt", "updatedAt")
SELECT 'cal2ev_' || sp."id", sp."adminId", ev."id", NOW(), NOW()
FROM "StaffPermission" sp
JOIN "Permission" cal ON cal."id" = sp."permissionId" AND cal."resource" = 'CALENDAR'
JOIN "Permission" ev ON ev."resource" = 'EVENTS' AND ev."type" = cal."type"
ON CONFLICT ("adminId", "permissionId") DO NOTHING;

-- Saved custom role templates: add the matching EVENTS grant next to each CALENDAR grant
UPDATE "RoleTemplate" rt
SET "permissionIds" = (
  SELECT array_agg(DISTINCT x) FROM unnest(
    rt."permissionIds" || ARRAY(
      SELECT ev."id" FROM "Permission" cal
      JOIN "Permission" ev ON ev."resource" = 'EVENTS' AND ev."type" = cal."type"
      WHERE cal."resource" = 'CALENDAR' AND cal."id" = ANY(rt."permissionIds")
    )
  ) AS x
)
WHERE EXISTS (SELECT 1 FROM "Permission" cal WHERE cal."resource" = 'CALENDAR' AND cal."id" = ANY(rt."permissionIds"));
