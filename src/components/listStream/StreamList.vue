<script setup lang="ts">
import type {
  StreamItemClipType,
  StreamItemLiveStreamType,
  StreamItemLiveType,
  StreamItemType,
  StreamItemVideoType,
} from '@/components/listStream/types/streamItemType'
import {
  isContentStream,
  isSameStreamItem,
  isStream,
  streamItemKey,
} from '@/components/listStream/types/streamItemType'
import { browser } from 'wxt/browser'
import { streamItemProfileUrl } from '@/utils/util'
import AppBusiness from '@/services/business/appBusiness'
import useSystemStore from '@/store/system/useSystemStore'
import { useI18n } from 'vue-i18n'
import { VList } from 'vuetify/components/VList'
import { v4 as uuidV4 } from 'uuid'
import { mdiMagnify } from '@mdi/js'

const system = useSystemStore()
const { t } = useI18n()

const props = defineProps<{
  items: StreamItemType[]
  disableContextMenu?: boolean
  disableCategoryMenu?: boolean
  disableNotificationMenu?: boolean
  disableViewCount?: boolean
  dump?: string
  parent?: StreamItemType
  streams?: StreamItemLiveStreamType[]
  loading?: boolean
}>()

const detailItem = defineModel<StreamItemType | undefined>('detailItem')
const menuShow = ref<StreamItemType>()

const detailType = ref<'video' | 'clip'>()
const videos = reactive<{ items: StreamItemVideoType[]; cursor?: string }>({
  items: [],
})
const clips = reactive<{ items: StreamItemClipType[]; cursor?: string }>({
  items: [],
})
const keyListItem = uuidV4()

const streamCategoryNotification = ref<StreamItemLiveStreamType>()
const streamGroupStream = ref<StreamItemLiveStreamType>()

// Category notifications only exist for Twitch
const twitchStreams = computed(() => props.streams?.filter((value) => value.type === 'twitch'))

const hasMoreItems = computed(() => {
  if (detailType.value === 'video') return !!videos.cursor
  if (detailType.value === 'clip') return !!clips.cursor
  return false
})

function itemClick(value: { item: StreamItemType; middle?: boolean }): void {
  if (detailItem.value) return void (detailItem.value = undefined)
  if (isStream(value.item))
    return void browser.tabs.create({ url: streamItemProfileUrl(value.item), active: !value.middle })
  if (isContentStream(value.item)) return void browser.tabs.create({ url: value.item.url, active: !value.middle })
}

watch(
  () => props.items,
  (items, oldItems) => {
    // Only the list that shows the detail item follows it, the other lists (like other groups) leave it alone
    if (!detailItem.value || !oldItems.some((value) => isSameStreamItem(value, detailItem.value!))) return
    detailItem.value = items.find((value) => isSameStreamItem(value, detailItem.value!))
  }
)

function menuItemClick(value: { type: 'video' | 'clip'; item: StreamItemType }): void {
  detailItem.value = value.item

  videos.items = []
  videos.cursor = undefined
  clips.items = []
  clips.cursor = undefined

  nextTick(() => {
    if (value.type === 'video') enableVideo()
    if (value.type === 'clip') enableClip()
  })
}
function enableVideo() {
  system.setVideoOrder('time')
  detailType.value = 'video'
  fetchVideos()
}
function enableClip() {
  system.setClipPeriod('7d')
  detailType.value = 'clip'
  fetchClips()
}

watch([detailType, detailItem], () => {
  if (!detailItem.value) return void system.setHeaderAppBarView(undefined)
  system.setHeaderAppBarView(detailType.value)
})
watch(
  () => system.videoOrder,
  () => {
    videos.cursor = undefined
    fetchVideos()
  }
)
watch(
  () => system.clipPeriod,
  () => {
    clips.cursor = undefined
    fetchClips()
  }
)

function fetchMore() {
  if (detailType.value === 'video') fetchVideos()
  if (detailType.value === 'clip') fetchClips()
}

const fetching = ref(false)
async function fetchVideos() {
  if (!detailItem.value) return
  system.loading()
  fetching.value = true
  try {
    const response = await AppBusiness.getUserVideosArchive(
      system.getAccountByType(detailItem.value.type),
      detailItem.value.id,
      system.videoOrder,
      videos.cursor,
      20
    )

    if (videos.cursor) videos.items.push(...response.items)
    else videos.items = response.items
    videos.cursor = response.cursor
  } finally {
    system.loaded()
    fetching.value = false
  }
}
async function fetchClips() {
  if (!detailItem.value) return
  system.loading()
  fetching.value = true
  try {
    const response = await AppBusiness.getUserClips(
      system.getAccountByType(detailItem.value.type),
      detailItem.value.id,
      system.clipPeriod,
      clips.cursor,
      20
    )

    if (clips.cursor) clips.items.push(...response.items)
    else clips.items = response.items
    clips.cursor = response.cursor
  } finally {
    system.loaded()
    fetching.value = false
  }
}

function showItem(item: StreamItemType) {
  return !detailItem.value || isSameStreamItem(detailItem.value, item)
}

// The dialogs work on the channel of the item
function showCategoryNotificationDialog(item: StreamItemLiveType) {
  streamCategoryNotification.value = props.streams?.find((value) => value.type === item.type && value.id === item.id)
}

function showGroupStreamDialog(item: StreamItemLiveType) {
  streamGroupStream.value = props.streams?.find((value) => value.type === item.type && value.id === item.id)
}
</script>

<template>
  <div class="d-flex flex-column flex-grow-1">
    <v-list v-if="props.items.length" :accesskey="detailItem ? undefined : 'l'" class="bg-transparent py-0">
      <template v-for="(item, idx) in props.items" :key="`${keyListItem}:${streamItemKey(item)}`">
        <StreamListItem
          v-show="showItem(item)"
          v-model:detail-item="detailItem"
          v-model:menu-show="menuShow"
          :disable-category-menu="props.disableCategoryMenu"
          :disable-context-menu="props.disableContextMenu"
          :disable-notification-menu="props.disableNotificationMenu"
          :disable-view-count="props.disableViewCount"
          :disabled="!showItem(item)"
          :dump="props.dump"
          :item="item"
          :parent="props.parent"
          @item-click="itemClick"
          @menu-item-click="menuItemClick"
          @menu-item-category-notification-click="showCategoryNotificationDialog"
          @menu-item-group-stream-click="showGroupStreamDialog"
        />
        <v-divider v-if="idx !== props.items.length - 1 && !detailItem" />
      </template>
    </v-list>
    <v-row v-else density="compact" class="align-center justify-center flex-grow-1">
      <v-col v-if="props.loading" cols="auto" class="text-center">
        <v-progress-circular color="primary" indeterminate />
      </v-col>
      <v-col v-else cols="auto" class="text-center">
        {{ t('streamList.noItems') }}
      </v-col>
    </v-row>
    <CategoryNotificationDialog
      v-if="streamCategoryNotification && !!twitchStreams?.length"
      :model-value="!!streamCategoryNotification"
      :streams="twitchStreams"
      :stream-item="streamCategoryNotification"
      @update:model-value="streamCategoryNotification = $event ? streamCategoryNotification : undefined"
    />
    <GroupStreamDialog
      v-if="streamGroupStream && !!props.streams?.length"
      :model-value="!!streamGroupStream"
      :streams="props.streams"
      :stream-item="streamGroupStream"
      @update:model-value="streamGroupStream = $event ? streamGroupStream : undefined"
    />
    <template v-if="detailItem">
      <template v-if="detailType === 'video'">
        <h2 class="mt-2">{{ t('streamList.videos') }}</h2>
        <v-divider class="mt-1 mb-2" />
        <StreamList disable-context-menu :items="videos.items" :parent="detailItem" />
      </template>
      <template v-if="detailType === 'clip'">
        <h2 class="mt-2">{{ t('streamList.clips') }}</h2>
        <v-divider class="mt-1 mb-2" />
        <StreamList disable-context-menu :items="clips.items" :parent="detailItem" />
      </template>
      <v-btn
        v-if="hasMoreItems"
        block
        class="mt-2"
        :disabled="fetching"
        height="54"
        :loading="fetching"
        @click="fetchMore()"
      >
        <v-icon class="mr-2" size="x-large" :icon="mdiMagnify" />
        <span>{{ t('streamList.searchMore') }}</span>
      </v-btn>
    </template>
  </div>
</template>

<style scoped lang="scss"></style>
