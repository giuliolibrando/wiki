import { audit } from '../helpers/audit.ts'
import { hasUserSession, requestUserId } from '../helpers/requester.ts'
import { elevatedGroupGuard } from '../helpers/userGuards.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

/**
 * Group managers API Routes
 *
 * Two audiences, registered under the same `/groups` prefix as `api/groups.ts`:
 *
 * - **Administrators** (`write:groups` / `manage:groups`) name and remove a group's managers, under
 *   `/:groupId/managers`. Delegating a group is staffing it at one remove, so it asks the same
 *   `elevatedGroupGuard` as adding a member does — and on top of that refuses every elevated group and
 *   the guests group outright (`groupManagers.delegationRefusal`), whoever is asking.
 * - **Managers** staff the groups delegated to them, under `/managed`. These routes declare no route
 *   permission: what they turn on is a row in `groupManagers`, not anything on the session's list, so
 *   the handler asks `groupManagers.mayStaff` instead. They are for a signed-in session only — no
 *   `config.scope`, so a personal access token is refused by the bearer hook, and a system API key
 *   acts as nobody and so manages nothing.
 */

const groupIdParam = {
  type: 'object',
  properties: { groupId: { type: 'string', format: 'uuid' } },
  required: ['groupId']
} as const

const groupUserParams = {
  type: 'object',
  properties: {
    groupId: { type: 'string', format: 'uuid' },
    userId: { type: 'string', format: 'uuid' }
  },
  required: ['groupId', 'userId']
} as const

const okResponse = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, message: { type: 'string' } }
} as const

/**
 * The signed-in user's id, after checking that a delegation over the group is in force for them.
 * Replies and answers null when it is not.
 */
async function managerFor(
  req: FastifyRequest,
  reply: FastifyReply,
  groupId: string
): Promise<string | null> {
  const userId = hasUserSession(req) ? requestUserId(req) : null
  if (!userId) {
    reply.unauthorized('You must be signed in.')
    return null
  }
  const refusal = await WIKI.models.groupManagers.mayStaff(groupId, userId)
  if (refusal) {
    throw refusal
  }
  return userId
}

async function routes(app: FastifyInstance) {
  // ==========================================================================
  // ADMINISTRATORS
  // ==========================================================================

  /**
   * LIST GROUP MANAGERS
   */
  app.get<{ Params: { groupId: string } }>(
    '/:groupId/managers',
    {
      config: {
        permissions: ['read:groups', 'write:groups', 'manage:groups']
      },
      schema: {
        summary: 'List the managers of a group',
        description:
          'The users a group has been delegated to: they may add and remove its ordinary members without holding write:groups or manage:groups.',
        tags: ['Groups'],
        params: groupIdParam,
        response: {
          200: {
            description: 'The group managers, by name',
            type: 'array',
            items: { $ref: 'UserLookup#' }
          }
        }
      }
    },
    async (req, reply) => {
      const group = await WIKI.models.groups.getGroupById(req.params.groupId)
      if (!group) {
        return reply.notFound('Group does not exist.')
      }
      return WIKI.models.groupManagers.getManagers(group.id)
    }
  )

  /**
   * ADD GROUP MANAGER
   */
  app.post<{ Params: { groupId: string; userId: string } }>(
    '/:groupId/managers/:userId',
    {
      config: {
        permissions: ['write:groups', 'manage:groups']
      },
      schema: {
        summary: 'Make a user a manager of a group',
        description:
          'Refused for the guests group, for any group carrying an elevated permission, and for system users.',
        tags: ['Groups'],
        params: groupUserParams,
        response: { 200: okResponse }
      }
    },
    async (req, reply) => {
      const group = await WIKI.models.groups.getGroupById(req.params.groupId)
      if (!group) {
        return reply.notFound('Group does not exist.')
      }
      const guardRefusal = elevatedGroupGuard(req, group, 'delegate the group')
      if (guardRefusal) {
        throw guardRefusal
      }
      const user = await WIKI.models.users.getById(req.params.userId)
      if (!user) {
        return reply.notFound('User does not exist.')
      }

      const added = await WIKI.models.groupManagers.addManager(group.id, user.id)
      if (!added) {
        return reply.conflict('User is already a manager of this group.')
      }

      await audit(req, 'admin', 'assignGroupManager', {
        groupId: group.id,
        groupName: group.name,
        targetUserId: user.id,
        targetName: user.name,
        targetEmail: user.email
      })

      return { ok: true, message: 'User is now a manager of the group.' }
    }
  )

  /**
   * REMOVE GROUP MANAGER
   */
  app.delete<{ Params: { groupId: string; userId: string } }>(
    '/:groupId/managers/:userId',
    {
      config: {
        permissions: ['write:groups', 'manage:groups']
      },
      schema: {
        summary: 'Remove a manager from a group',
        description: 'Ends the delegation. The user stays a member if they were one.',
        tags: ['Groups'],
        params: groupUserParams,
        response: { 204: { description: 'Manager removed' } }
      }
    },
    async (req, reply) => {
      const group = await WIKI.models.groups.getGroupById(req.params.groupId)
      if (!group) {
        return reply.notFound('Group does not exist.')
      }
      // -> No elevated guard here: a delegation on an elevated group is already never honoured, and
      //    removing a stale one is only ever a tidy-up.
      const removed = await WIKI.models.groupManagers.removeManager(group.id, req.params.userId)
      if (!removed) {
        return reply.notFound('User is not a manager of this group.')
      }

      const user = await WIKI.models.users.getById(req.params.userId)
      await audit(req, 'admin', 'unassignGroupManager', {
        groupId: group.id,
        groupName: group.name,
        targetUserId: req.params.userId,
        targetName: user?.name ?? null,
        targetEmail: user?.email ?? null
      })

      return reply.code(204).send()
    }
  )

  // ==========================================================================
  // MANAGERS
  // ==========================================================================

  /**
   * LIST GROUPS I MANAGE
   */
  app.get(
    '/managed',
    {
      // No route-level permissions: being a manager is a row in `groupManagers`, not a permission.
      schema: {
        summary: 'List the groups the current user manages',
        description:
          'Suspended delegations — on a group that has since gained an elevated permission — are listed with isSuspended set, and cannot be used.',
        tags: ['Groups'],
        response: {
          200: {
            description: 'The managed groups, by name',
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                name: { type: 'string' },
                userCount: { type: 'integer' },
                isSuspended: { type: 'boolean' }
              }
            }
          }
        }
      }
    },
    async (req, reply) => {
      const userId = hasUserSession(req) ? requestUserId(req) : null
      if (!userId) {
        return reply.unauthorized('You must be signed in.')
      }
      return WIKI.models.groupManagers.managedBy(userId)
    }
  )

  /**
   * LIST MEMBERS OF A GROUP I MANAGE
   */
  app.get<{
    Params: { groupId: string }
    Querystring: { filter?: string; page?: number; limit?: number }
  }>(
    '/managed/:groupId/users',
    {
      // No route-level permissions: checked against `groupManagers` in the handler.
      schema: {
        summary: 'List the members of a group the current user manages',
        description: 'Members are shown as lookups: name, handle and avatar, never the email.',
        tags: ['Groups'],
        params: groupIdParam,
        querystring: {
          type: 'object',
          properties: {
            filter: {
              type: 'string',
              description: 'Case-insensitive substring of the name, or the start of the handle.',
              maxLength: 255
            },
            page: { type: 'integer', minimum: 1, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
          }
        },
        response: {
          200: {
            description: 'A page of group members',
            type: 'object',
            properties: {
              page: { type: 'integer' },
              limit: { type: 'integer' },
              total: { type: 'integer' },
              users: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    name: { type: 'string' },
                    handle: { type: 'string' },
                    hasAvatar: { type: 'boolean' },
                    isActive: { type: 'boolean' },
                    isManager: { type: 'boolean' }
                  }
                }
              }
            }
          }
        }
      }
    },
    async (req, reply) => {
      if (!(await managerFor(req, reply, req.params.groupId))) {
        return reply
      }
      const page = req.query.page ?? 1
      const limit = req.query.limit ?? 20
      const { total, users } = await WIKI.models.groupManagers.getMembers(req.params.groupId, {
        filter: req.query.filter,
        page,
        limit
      })
      return { page, limit, total, users }
    }
  )

  /**
   * SEARCH USERS TO ADD TO A GROUP I MANAGE
   */
  app.get<{
    Params: { groupId: string }
    Querystring: { query?: string; page?: number; limit?: number }
  }>(
    '/managed/:groupId/candidates',
    {
      // No route-level permissions: checked against `groupManagers` in the handler.
      schema: {
        summary: 'Search the users that may be added to a group the current user manages',
        description:
          'Active accounts that are not yet members, matched on the name or the start of the handle — never on the email.',
        tags: ['Groups'],
        params: groupIdParam,
        querystring: {
          type: 'object',
          properties: {
            query: { type: 'string', maxLength: 255 },
            page: { type: 'integer', minimum: 1, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
          }
        },
        response: {
          200: {
            description: 'A page of matching users',
            type: 'object',
            properties: {
              total: { type: 'integer' },
              users: { type: 'array', items: { $ref: 'UserLookup#' } }
            }
          }
        }
      }
    },
    async (req, reply) => {
      if (!(await managerFor(req, reply, req.params.groupId))) {
        return reply
      }
      return WIKI.models.groupManagers.getCandidates(req.params.groupId, {
        query: req.query.query,
        page: req.query.page ?? 1,
        limit: req.query.limit ?? 10
      })
    }
  )

  /**
   * ADD A MEMBER TO A GROUP I MANAGE
   */
  app.post<{ Params: { groupId: string; userId: string } }>(
    '/managed/:groupId/users/:userId',
    {
      // No route-level permissions: checked against `groupManagers` in the handler.
      schema: {
        summary: 'Add a user to a group the current user manages',
        description: 'The user must be an active account that is not a system user.',
        tags: ['Groups'],
        params: groupUserParams,
        response: { 200: okResponse }
      }
    },
    async (req, reply) => {
      if (!(await managerFor(req, reply, req.params.groupId))) {
        return reply
      }
      const group = (await WIKI.models.groups.getGroupById(req.params.groupId))!
      const user = await WIKI.models.users.getById(req.params.userId)
      // -> A disabled account reads as missing, as it does in the candidates a manager is offered
      if (!user || !user.isActive) {
        return reply.notFound('User does not exist.')
      }
      const violation = WIKI.models.groups.guestMembershipViolation(group.id, user)
      if (violation) {
        return reply.conflict(violation)
      }

      const assigned = await WIKI.models.groups.assignUserToGroup(group.id, user.id, req)
      if (!assigned) {
        return reply.conflict('User is already assigned to this group.')
      }

      await audit(req, 'admin', 'assignUserToGroup', {
        groupId: group.id,
        groupName: group.name,
        targetUserId: user.id,
        targetName: user.name,
        targetEmail: user.email,
        asGroupManager: true
      })

      return { ok: true, message: 'User added to the group.' }
    }
  )

  /**
   * REMOVE A MEMBER FROM A GROUP I MANAGE
   */
  app.delete<{ Params: { groupId: string; userId: string } }>(
    '/managed/:groupId/users/:userId',
    {
      // No route-level permissions: checked against `groupManagers` in the handler.
      schema: {
        summary: 'Remove a user from a group the current user manages',
        description:
          'A manager may not remove another manager of the group, nor themselves — that is for an administrator.',
        tags: ['Groups'],
        params: groupUserParams,
        response: { 204: { description: 'User removed' } }
      }
    },
    async (req, reply) => {
      if (!(await managerFor(req, reply, req.params.groupId))) {
        return reply
      }
      const groupId = req.params.groupId
      const targetId = req.params.userId
      if (!(await WIKI.models.groups.isUserInGroup(groupId, targetId))) {
        return reply.notFound('User is not assigned to this group.')
      }
      if (await WIKI.models.groupManagers.isManager(groupId, targetId)) {
        return reply.forbidden('A manager of the group can only be removed by an administrator.')
      }

      const group = (await WIKI.models.groups.getGroupById(groupId))!
      const user = await WIKI.models.users.getById(targetId)
      await WIKI.models.groups.unassignUserFromGroup(groupId, targetId, req)

      await audit(req, 'admin', 'unassignUserFromGroup', {
        groupId: group.id,
        groupName: group.name,
        targetUserId: targetId,
        targetName: user?.name ?? null,
        targetEmail: user?.email ?? null,
        asGroupManager: true
      })

      return reply.code(204).send()
    }
  )
}

export default routes
