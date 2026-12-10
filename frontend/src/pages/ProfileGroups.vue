<template>
  <w-page class="py-4">
    <div class="w-section-header">{{ t('profile.groups') }}</div>
    <div class="p-4">
      <div class="text-body2">{{ t('profile.groupsInfo') }}</div>
      <w-list class="mt-6" bordered separator>
        <w-item v-if="state.groups.length === 0 && state.loading < 1">
          <w-item-section>
            <span class="text-negative">{{ t('profile.groupsNone') }}</span>
          </w-item-section>
        </w-item>
        <w-item v-for="grp of state.groups" :key="grp.id">
          <w-item-section avatar>
            <w-avatar color="secondary" text-color="white" icon="la:users" rounded />
          </w-item-section>
          <w-item-section>
            <strong>{{ grp.name }}</strong>
          </w-item-section>
        </w-item>
      </w-list>
    </div>

    <!-- Only drawn for somebody an administrator has made manager of at least one group -->
    <template v-if="state.managed.length > 0">
      <div class="w-section-header mt-4">{{ t('profile.managedGroups') }}</div>
      <div class="p-4">
        <div class="text-body2">{{ t('profile.managedGroupsInfo') }}</div>
        <w-list class="mt-6" bordered separator>
          <w-item v-for="grp of state.managed" :key="grp.id">
            <w-item-section avatar>
              <w-avatar color="primary" text-color="white" icon="la:user-shield" rounded />
            </w-item-section>
            <w-item-section>
              <w-item-label>
                <strong>{{ grp.name }}</strong>
              </w-item-label>
              <w-item-label caption v-if="grp.isSuspended" class="text-negative">{{
                t('profile.managedGroupSuspended')
              }}</w-item-label>
              <w-item-label caption v-else>{{
                t('profile.managedGroupMemberCount', { count: grp.userCount }, grp.userCount)
              }}</w-item-label>
            </w-item-section>
            <w-item-section side v-if="!grp.isSuspended">
              <w-btn
                class="acrylic-btn"
                flat
                no-caps
                icon="la:users-cog"
                color="primary"
                :label="t(`profile.managedGroupManage`)"
                @click="manageGroup(grp)" />
            </w-item-section>
          </w-item>
        </w-list>
      </div>
    </template>

    <w-inner-loading :showing="state.loading > 0" />
  </w-page>
</template>

<script setup>
import { useI18n } from 'vue-i18n'

import { dialog } from '@/composables/dialog'
import { useMeta } from '@/composables/meta'
import { notify } from '@/composables/notify'
import { onMounted, reactive } from 'vue'

import GroupMembersDialog from '@/components/GroupMembersDialog.vue'

// I18N

const { t } = useI18n()

// META

useMeta(() => ({
  title: t('profile.groups')
}))

// DATA

const state = reactive({
  groups: [],
  managed: [],
  loading: 0
})

// METHODS

/**
 * The groups come from the session's own endpoint rather than from `users/:id`: reading an arbitrary
 * user requires `read:users`, which a regular user does not have.
 */
async function fetchGroups() {
  state.loading++
  try {
    const groups = await API_CLIENT.get('users/profile/groups').json()
    state.groups = groups ?? []
  } catch (err) {
    notify({
      type: 'negative',
      message: t('profile.groupsLoadingFailed'),
      caption: err.message
    })
  }
  state.loading--
}

/**
 * The groups an administrator has delegated to this user (`groups/managed`). A failure here is not
 * reported: most users manage nothing, and the section simply stays hidden.
 */
async function fetchManaged() {
  state.loading++
  try {
    const managed = await API_CLIENT.get('groups/managed').json()
    state.managed = managed ?? []
  } catch {
    state.managed = []
  }
  state.loading--
}

function manageGroup(grp) {
  dialog({
    component: GroupMembersDialog,
    componentProps: { group: grp }
  }).onOk((changed) => {
    // -> Member counts here, and possibly one's own groups above, may have moved
    if (changed) {
      fetchGroups()
      fetchManaged()
    }
  })
}

// MOUNTED

onMounted(() => {
  fetchGroups()
  fetchManaged()
})
</script>
