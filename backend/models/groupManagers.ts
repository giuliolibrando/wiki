import { and, count, eq, notExists, or, ilike } from 'drizzle-orm'
import {
  groupManagers as managersTable,
  groups as groupsTable,
  userGroups,
  users as usersTable
} from '../db/schema.ts'
import { CustomError } from '../helpers/common.ts'
import { escapeLikePattern, isElevated } from './groups.ts'
import type { UserLookup } from './users.ts'

/** A group as the person who manages it sees it. */
export interface ManagedGroup {
  id: string
  name: string
  userCount: number
  /**
   * Whether the delegation is suspended because the group now carries an elevated permission. Such a
   * group is still listed, so its manager can tell why the controls are gone, but cannot be staffed.
   */
  isSuspended: boolean
}

/** A member of a group, as its manager sees them: the lookup shape, never the email. */
export interface ManagedGroupMember extends UserLookup {
  isActive: boolean
  /** Whether this member is also a manager of the group, which another manager may not remove. */
  isManager: boolean
}

export interface ManagedGroupMemberPage {
  total: number
  users: ManagedGroupMember[]
}

export interface ManagedGroupCandidatePage {
  total: number
  users: UserLookup[]
}

/**
 * Group managers model
 *
 * A delegation of ONE group's membership to somebody who holds neither `write:groups` nor
 * `manage:groups`. See `groupManagers` in `db/schema.ts` for what a manager may and may not do.
 *
 * The routes that ASK for a delegation are in `api/groups.ts`; this answers the questions about the
 * data, and `mayStaff` is the single place that decides whether a delegation is in force, so that the
 * listing, the candidates and the two writes cannot disagree about it.
 */
class GroupManagers {
  /**
   * Why a group cannot be delegated at all, or null when it can.
   *
   * The guests group is what anonymous visitors are and holds the guest account alone; a group
   * carrying an elevated permission is a route to every other permission on the wiki, and staffing it
   * is the act the elevated guards exist to keep for `manage:groups` and `manage:system`.
   */
  delegationRefusal(group: { id: string; permissions: string[] }): string | null {
    if (group.id === WIKI.data.systemIds.guestsGroupId) {
      return 'The guests group cannot be delegated.'
    }
    if (isElevated(group.permissions)) {
      return 'A group that administers the wiki cannot be delegated: staffing it would hand out its permissions.'
    }
    return null
  }

  /**
   * The managers of a group, ordered by name.
   */
  async getManagers(groupId: string): Promise<UserLookup[]> {
    const rows = await WIKI.db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        handle: usersTable.handle,
        hasAvatar: usersTable.hasAvatar
      })
      .from(managersTable)
      .innerJoin(usersTable, eq(usersTable.id, managersTable.userId))
      .where(eq(managersTable.groupId, groupId))
      .orderBy(usersTable.name)
    return rows.map((row) => ({ ...row, handle: row.handle ?? '' }))
  }

  async isManager(groupId: string, userId: string): Promise<boolean> {
    const total = await WIKI.db.$count(
      managersTable,
      and(eq(managersTable.groupId, groupId), eq(managersTable.userId, userId))
    )
    return total > 0
  }

  /**
   * Name a user manager of a group. The caller has already checked that it may; this refuses only
   * what no caller may do: a group that cannot be delegated, or an account that cannot sign in.
   *
   * @returns False if the user already manages the group
   */
  async addManager(groupId: string, userId: string): Promise<boolean> {
    const group = await WIKI.models.groups.getGroupById(groupId)
    if (!group) {
      throw new CustomError('groupNotFound', 'Group does not exist.', 404)
    }
    const refusal = this.delegationRefusal(group)
    if (refusal) {
      throw new CustomError('groupDelegationForbidden', refusal, 409)
    }
    const user = await WIKI.models.users.getById(userId)
    if (!user) {
      throw new CustomError('userNotFound', 'User does not exist.', 404)
    }
    if (user.isSystem) {
      throw new CustomError('groupDelegationForbidden', 'A system user cannot manage a group.', 409)
    }
    const result = await WIKI.db
      .insert(managersTable)
      .values({ groupId, userId })
      .onConflictDoNothing()
    return (result.rowCount ?? 0) > 0
  }

  /**
   * @returns False if the user did not manage the group
   */
  async removeManager(groupId: string, userId: string): Promise<boolean> {
    const result = await WIKI.db
      .delete(managersTable)
      .where(and(eq(managersTable.groupId, groupId), eq(managersTable.userId, userId)))
    return (result.rowCount ?? 0) > 0
  }

  /**
   * The groups a user manages, ordered by name — suspended ones included, flagged as such.
   */
  async managedBy(userId: string): Promise<ManagedGroup[]> {
    const rows = await WIKI.db
      .select({
        id: groupsTable.id,
        name: groupsTable.name,
        permissions: groupsTable.permissions
      })
      .from(managersTable)
      .innerJoin(groupsTable, eq(groupsTable.id, managersTable.groupId))
      .where(eq(managersTable.userId, userId))
      .orderBy(groupsTable.name)

    const result: ManagedGroup[] = []
    for (const row of rows) {
      result.push({
        id: row.id,
        name: row.name,
        userCount: await WIKI.models.groups.countUsersInGroup(row.id),
        isSuspended:
          this.delegationRefusal({
            id: row.id,
            permissions: (row.permissions ?? []) as string[]
          }) !== null
      })
    }
    return result
  }

  /**
   * Whether a delegation is in force: the user manages the group, can sign in, and the group may be
   * delegated AS IT STANDS NOW. Asked on every read and write a manager makes, never cached, so that a
   * group gaining an elevated permission suspends its managers in the same instant.
   *
   * @returns The refusal to throw, or null when the user may staff the group
   */
  async mayStaff(groupId: string, userId: string): Promise<CustomError | null> {
    const group = await WIKI.models.groups.getGroupById(groupId)
    // -> Not found and not delegated read the same, so that a manager cannot probe for group ids
    if (!group || !(await this.isManager(groupId, userId))) {
      return new CustomError('groupNotManaged', 'You do not manage this group.', 404)
    }
    const refusal = this.delegationRefusal(group)
    if (refusal) {
      return new CustomError('groupDelegationSuspended', refusal, 403)
    }
    const user = await WIKI.models.users.getById(userId)
    if (!user?.isActive) {
      return new CustomError('groupNotManaged', 'You do not manage this group.', 404)
    }
    return null
  }

  /**
   * A page of a group's members, as its manager sees them.
   *
   * @param filter Optional case-insensitive substring matched against the name and handle — never the
   *   email, which a manager is not shown
   */
  async getMembers(
    groupId: string,
    { filter = '', page = 1, limit = 20 }: { filter?: string; page?: number; limit?: number } = {}
  ): Promise<ManagedGroupMemberPage> {
    const conditions = [eq(userGroups.groupId, groupId)]
    const term = filter.trim()
    if (term) {
      const pattern = escapeLikePattern(term)
      conditions.push(
        or(ilike(usersTable.name, `%${pattern}%`), ilike(usersTable.handle, `${pattern}%`))!
      )
    }
    const where = and(...conditions)

    const totals = await WIKI.db
      .select({ total: count() })
      .from(userGroups)
      .innerJoin(usersTable, eq(usersTable.id, userGroups.userId))
      .where(where)

    const rows = await WIKI.db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        handle: usersTable.handle,
        hasAvatar: usersTable.hasAvatar,
        isActive: usersTable.isActive,
        managerId: managersTable.userId
      })
      .from(userGroups)
      .innerJoin(usersTable, eq(usersTable.id, userGroups.userId))
      .leftJoin(
        managersTable,
        and(
          eq(managersTable.groupId, userGroups.groupId),
          eq(managersTable.userId, userGroups.userId)
        )
      )
      .where(where)
      .orderBy(usersTable.name)
      .limit(limit)
      .offset((page - 1) * limit)

    return {
      total: totals[0]?.total ?? 0,
      users: rows.map(({ managerId, ...row }) => ({
        ...row,
        handle: row.handle ?? '',
        isManager: managerId !== null
      }))
    }
  }

  /**
   * A page of the accounts a manager may add to a group: active, not the guest account, not already
   * in it. Matched like `users.lookup` — on the name and the start of the handle, never the email.
   */
  async getCandidates(
    groupId: string,
    { query = '', page = 1, limit = 10 }: { query?: string; page?: number; limit?: number } = {}
  ): Promise<ManagedGroupCandidatePage> {
    const conditions = [
      eq(usersTable.isActive, true),
      eq(usersTable.isSystem, false),
      notExists(
        WIKI.db
          .select({ userId: userGroups.userId })
          .from(userGroups)
          .where(and(eq(userGroups.userId, usersTable.id), eq(userGroups.groupId, groupId)))
      )
    ]
    const term = query.trim()
    if (term) {
      const pattern = escapeLikePattern(term)
      conditions.push(
        or(ilike(usersTable.name, `%${pattern}%`), ilike(usersTable.handle, `${pattern}%`))!
      )
    }
    const where = and(...conditions)

    const totals = await WIKI.db.select({ total: count() }).from(usersTable).where(where)
    const rows = await WIKI.db
      .select({
        id: usersTable.id,
        name: usersTable.name,
        handle: usersTable.handle,
        hasAvatar: usersTable.hasAvatar
      })
      .from(usersTable)
      .where(where)
      .orderBy(usersTable.name)
      .limit(limit)
      .offset((page - 1) * limit)

    return {
      total: totals[0]?.total ?? 0,
      users: rows.map((row) => ({ ...row, handle: row.handle ?? '' }))
    }
  }
}

export const groupManagers = new GroupManagers()
