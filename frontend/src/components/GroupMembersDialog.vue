<template>
  <w-dialog v-model="dialogVisible" @hide="onDialogHide">
    <w-card class="group-members-dialog" style="width: 640px; max-width: 90vw">
      <w-card-section class="card-header">
        <w-icon name="la:users-cog" size="sm" class="mr-2" />
        <span>{{ t('profile.managedGroupMembersTitle', { groupName: props.group.name }) }}</span>
      </w-card-section>
      <w-card-section class="py-2 flex items-center flex-nowrap">
        <w-input
          class="flex-1"
          v-model="state.filter"
          dense
          :placeholder="t(`profile.managedGroupFilter`)"
          :aria-label="t(`profile.managedGroupFilter`)"
          clearable
          hide-bottom-space>
          <template #prepend>
            <w-icon name="la:search" />
          </template>
        </w-input>
        <w-btn
          class="ml-2"
          unelevated
          icon="la:user-plus"
          :label="t(`profile.managedGroupAddMembers`)"
          color="primary"
          no-caps
          @click="addMembers" />
      </w-card-section>
      <w-separator />
      <div class="group-members-dialog-list relative">
        <w-inner-loading :showing="state.loading > 0" />
        <div
          v-if="state.users.length < 1 && state.loading < 1"
          class="flex h-full flex-wrap items-center justify-center p-4">
          <div class="text-grey">{{ t('profile.managedGroupNoMembers') }}</div>
        </div>
        <w-list v-else separator>
          <w-item v-for="usr of state.users" :key="usr.id">
            <w-item-section avatar>
              <w-avatar v-if="usr.hasAvatar" size="md">
                <img :src="`/_user/` + usr.id + `/avatar`" />
              </w-avatar>
              <w-avatar v-else size="md" color="primary" text-color="white" icon="la:user" />
            </w-item-section>
            <w-item-section>
              <w-item-label>{{ usr.name }}</w-item-label>
              <w-item-label caption v-if="usr.handle">@{{ usr.handle }}</w-item-label>
            </w-item-section>
            <w-item-section side>
              <div class="flex flex-nowrap items-center">
                <span v-if="!usr.isActive" class="mr-2 inline-flex">
                  <w-icon name="la:ban" color="pink" />
                  <w-tooltip>{{ t('admin.users.inactive') }}</w-tooltip>
                </span>
                <!-- Another manager (or oneself) is an administrator's to remove; the API refuses it -->
                <span v-if="usr.isManager" class="inline-flex">
                  <w-icon name="la:user-shield" color="primary" />
                  <w-tooltip>{{ t('profile.managedGroupIsManager') }}</w-tooltip>
                </span>
                <w-btn
                  v-else
                  class="acrylic-btn"
                  flat
                  icon="la:user-minus"
                  color="accent"
                  :aria-label="t(`profile.managedGroupRemoveMember`)"
                  @click="removeMember(usr)">
                  <w-tooltip anchor="center left" self="center right">{{
                    t('profile.managedGroupRemoveMember')
                  }}</w-tooltip>
                </w-btn>
              </div>
            </w-item-section>
          </w-item>
        </w-list>
      </div>
      <w-separator />
      <div v-if="totalPages > 1" class="flex flex-wrap items-center justify-center py-2">
        <w-pagination
          v-model="state.page"
          :max="totalPages"
          :max-pages="7"
          boundary-numbers
          direction-links />
      </div>
      <w-card-actions class="card-actions">
        <div class="text-caption text-grey ml-2">
          {{ t('profile.managedGroupMemberCount', { count: state.total }, state.total) }}
        </div>
        <w-space />
        <w-btn
          class="acrylic-btn"
          flat
          :label="t(`common.actions.close`)"
          color="cancel"
          padding="xs md"
          @click="onDialogOK(state.changed)" />
      </w-card-actions>
    </w-card>
  </w-dialog>
</template>

<script setup>
import { debounce } from 'es-toolkit/function'
import { useI18n } from 'vue-i18n'

import { confirm, dialog, dialogComponentEmits, useDialogComponent } from '@/composables/dialog'
import { notify } from '@/composables/notify'
import { apiErrorMessage } from '@/helpers/apiError'
import { computed, onMounted, reactive, watch } from 'vue'

import UserSearchDialog from '@/components/UserSearchDialog.vue'

/*
  Staffing one group delegated to the signed-in user (`groupManagers` in the backend schema). Every
  call goes through `groups/managed/:groupId/...`, which checks the delegation on each request, so
  this needs no permission of its own on the client and shows members as lookups -- name, handle and
  avatar, never the email.
*/

// PROPS

const props = defineProps({
  /** The managed group, as `groups/managed` lists it. */
  group: {
    type: Object,
    required: true
  }
})

// EMITS

defineEmits([...dialogComponentEmits])

// DIALOG

const { dialogVisible, onDialogHide, onDialogOK } = useDialogComponent()

// I18N

const { t } = useI18n()

// DATA

const state = reactive({
  users: [],
  filter: '',
  loading: 0,
  total: 0,
  page: 1,
  pageSize: 10,
  // -> Whether anything was added or removed, so the caller knows to refresh its member counts
  changed: false
})

const baseUrl = computed(() => `groups/managed/${props.group.id}`)
const totalPages = computed(() => Math.ceil(state.total / state.pageSize))

// WATCHERS

watch(
  () => state.filter,
  debounce(() => {
    state.page = 1
    load()
  }, 400)
)
watch(() => state.page, load)

// METHODS

async function load() {
  state.loading++
  try {
    const resp = await API_CLIENT.get(`${baseUrl.value}/users`, {
      searchParams: {
        ...(state.filter ? { filter: state.filter } : {}),
        page: state.page,
        limit: state.pageSize
      }
    }).json()
    state.total = resp?.total ?? 0
    state.users = resp?.users ?? []
  } catch (err) {
    notify({
      type: 'negative',
      message: t('profile.managedGroupLoadFailed'),
      caption: apiErrorMessage(err)
    })
  }
  state.loading--
}

function addMembers() {
  dialog({
    component: UserSearchDialog,
    componentProps: {
      title: t('profile.managedGroupAddMembers'),
      candidatesUrl: `${baseUrl.value}/candidates`
    }
  }).onOk(async (users) => {
    state.loading++
    let added = 0
    for (const usr of users) {
      try {
        await API_CLIENT.post(`${baseUrl.value}/users/${usr.id}`).json()
        added++
      } catch (err) {
        notify({
          type: 'negative',
          message: t('admin.groups.assignUserFailed', { userName: usr.name }),
          caption: apiErrorMessage(err)
        })
      }
    }
    if (added > 0) {
      state.changed = true
      notify({
        type: 'positive',
        message: t('admin.groups.assignUserSuccess', { count: added }, added)
      })
    }
    state.loading--
    await load()
  })
}

function removeMember(user) {
  confirm({
    title: t('profile.managedGroupRemoveMember'),
    message: t('admin.groups.unassignUserConfirm', { userName: user.name }),
    cancel: true,
    persistent: true
  }).onOk(async () => {
    state.loading++
    try {
      await API_CLIENT.delete(`${baseUrl.value}/users/${user.id}`)
      state.changed = true
      notify({
        type: 'positive',
        message: t('admin.groups.unassignUserSuccess')
      })
    } catch (err) {
      notify({
        type: 'negative',
        message: apiErrorMessage(err)
      })
    }
    state.loading--
    await load()
  })
}

// MOUNTED

onMounted(load)
</script>

<style lang="scss">
.group-members-dialog {
  &-list {
    position: relative;
    height: 400px;
    max-height: 55vh;
    overflow-y: auto;
  }
}
</style>
