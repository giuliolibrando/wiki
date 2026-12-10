---
paths:
  - "backend/models/groupManagers.ts"
  - "backend/api/groupManagers.ts"
  - "backend/helpers/userGuards.ts"
  - "frontend/src/components/GroupMembersDialog.vue"
  - "frontend/src/components/GroupEditOverlay.vue"
  - "frontend/src/pages/ProfileGroups.vue"
---

# Group managers

A delegation of ONE group's membership to a user who holds neither `write:groups` nor
`manage:groups`: a row in `groupManagers` (`db/schema.ts`), not a permission. No global permission
was added for it, and none should be — being a manager is about a group, not about the site.

- **Who names them**: `write:groups` / `manage:groups`, in the group editor's **Managers** tab
  (`POST|DELETE /groups/:groupId/managers/:userId`). Naming a manager is staffing the group at one
  remove, so it goes through `elevatedGroupGuard` like adding a member does.
- **What a manager may do**: add and remove the group's ordinary members, from **Profile → Groups**
  (`/groups/managed/...`). Nothing else — not rename the group, not touch its rules or permissions,
  not remove another manager or themselves, not name managers. A manager need not be a member, and
  leaving the membership does not end the delegation.
- **Never on an elevated group, never on the guests group.** `groupManagers.delegationRefusal` is the
  one definition, and `mayStaff` asks it on EVERY manager request rather than only when the
  delegation is granted: a group that gains one of `ELEVATED_PERMISSIONS` later suspends its managers
  at once (listed with `isSuspended`, refused with 403) without anybody removing them. Loosening this
  would let whoever an administrator trusted with a team hand out `manage:users`.
- **The manager routes declare no route permission** and check `mayStaff` in the handler. They take a
  signed-in session only: no `config.scope`, so personal access tokens are refused, and a system API
  key acts as nobody. A group the caller does not manage reads as 404, the same as a missing one.
- **A manager sees lookups, never emails** — name, handle, avatar — and searches candidates on the
  name and the start of the handle, as `GET /users/lookup` does.
- **Audit**: naming and removing a manager are `assignGroupManager` / `unassignGroupManager`; a
  manager's own changes are the ordinary `assignUserToGroup` / `unassignUserFromGroup` with
  `meta.asGroupManager: true`, so a filter on the action finds both kinds of staffing.
- **Kept apart from `userGroups`** because `setUserGroups` and SCIM replace membership rows
  wholesale; a flag there would be silently dropped.
